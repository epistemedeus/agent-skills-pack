import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { runGate, checkRegistry, parseSseMessages, UsageError } from "../lib.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");

const GOOD_TOOLS = [
  {
    name: "get_weather",
    description: "Return the current weather for a city.",
    inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "save-note",
    description: "Save a note for the user.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

const BAD_TOOLS = [
  {
    name: "get weather",
    description: "",
    inputSchema: { type: "string", properties: [] },
  },
  {
    name: "delete_note",
    description: "Delete a note.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["note_id"] },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
  });
}

function rpcHandler({ tools, sse = false, delayMs = 0 }) {
  return async (req, res) => {
    const msg = JSON.parse((await readBody(req)) || "{}");
    if (msg.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    let result;
    if (msg.method === "initialize") {
      result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1.0.0" } };
    } else if (msg.method === "tools/list") {
      result = { tools };
    } else {
      const err = { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(err));
      return;
    }
    const payload = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
    const send = () => {
      if (sse) {
        res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "sess-1" });
        res.end("event: message\ndata: " + payload + "\n\n");
      } else {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-1" }).end(payload);
      }
    };
    if (delayMs) setTimeout(send, delayMs);
    else send();
  };
}

const servers = {};
async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: "http://127.0.0.1:" + server.address().port + "/mcp" };
}

let dir;
const files = {};

before(async () => {
  servers.good = await listen(rpcHandler({ tools: GOOD_TOOLS }));
  servers.sse = await listen(rpcHandler({ tools: GOOD_TOOLS, sse: true }));
  servers.bad = await listen(rpcHandler({ tools: BAD_TOOLS }));
  servers.slow = await listen(rpcHandler({ tools: GOOD_TOOLS, delayMs: 150 }));
  servers.auth401 = await listen(async (req, res) => {
    await readBody(req);
    res.writeHead(401, { "content-type": "application/json" }).end("{}");
  });
  servers.auth401ok = await listen(async (req, res) => {
    await readBody(req);
    res.writeHead(401, { "www-authenticate": 'Bearer resource_metadata="https://example.com/.well-known/oauth-protected-resource"' }).end();
  });
  servers.broken = await listen(async (req, res) => {
    await readBody(req);
    res.writeHead(200, { "content-type": "application/json" }).end("this is not json-rpc");
  });

  dir = await mkdtemp(join(tmpdir(), "mcp-store-gate-"));
  const write = async (name, value) => {
    const p = join(dir, name);
    await writeFile(p, typeof value === "string" ? value : JSON.stringify(value, null, 2));
    files[name] = p;
  };
  await write("server.valid.json", {
    $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
    name: "com.example/weather",
    description: "Weather lookups for agents.",
    version: "1.2.0",
    remotes: [{ type: "streamable-http", url: "https://mcp.example.com/mcp" }],
  });
  await write("server.package.json", {
    name: "io.github.example/notes",
    description: "Notes server.",
    version: "0.3.1-beta.1",
    packages: [{ registryType: "npm", identifier: "@example/notes", version: "0.3.1-beta.1", transport: { type: "stdio" } }],
  });
  await write("server.invalid.json", {
    name: "weather",
    description: "",
    version: "v1",
    remotes: [{ type: "websocket", url: "http://mcp.example.com/mcp" }],
  });
  await write("server.broken.json", "{ not json");
  await write("listing.valid.json", { privacyPolicyUrl: "https://example.com/privacy", supportUrl: "https://example.com/support" });
  await write("listing.invalid.json", { privacyPolicyUrl: "http://example.com/privacy" });
  await write("fixture.good.json", { url: servers.good.url });
});

after(async () => {
  for (const s of Object.values(servers)) await new Promise((r) => s.server.close(r));
  await rm(dir, { recursive: true, force: true });
});

// Async spawn: spawnSync would block this process's event loop and starve the mock servers.
function cli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args]);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
const ids = (report) => report.findings.map((f) => f.id);
const failed = (report, id) => report.findings.some((f) => f.id === id && f.severity === "error");

// ---------- library ----------

test("passing server passes all live targets", async () => {
  const r = await runGate({ input: servers.good.url, target: "all" });
  assert.equal(r.ok, true, JSON.stringify(r.findings));
  assert.equal(r.score, 100);
  assert.deepEqual(r.findings, []);
  const checked = r.checks.map((c) => c.id);
  for (const id of ["CLAUDE-001", "CLAUDE-002", "CLAUDE-003", "CLAUDE-004", "CLAUDE-005", "CLAUDE-006", "CHATGPT-001", "CHATGPT-002", "CHATGPT-003", "CHATGPT-004", "CHATGPT-005"]) {
    assert.ok(checked.includes(id), "missing " + id);
  }
});

test("SSE transport responses are parsed", async () => {
  const r = await runGate({ input: servers.sse.url, target: "claude" });
  assert.equal(r.ok, true, JSON.stringify(r.findings));
  assert.deepEqual(parseSseMessages('event: message\ndata: {"a":1}\n\n').map((m) => m.a), [1]);
});

test("fixture with url field is probed", async () => {
  const r = await runGate({ input: files["fixture.good.json"] });
  assert.equal(r.ok, true, JSON.stringify(r.findings));
  assert.equal(r.endpoint, servers.good.url);
});

test("missing annotations and invalid inputSchema fail", async () => {
  const r = await runGate({ input: servers.bad.url, target: "all" });
  assert.equal(r.ok, false);
  assert.ok(r.score < 100);
  for (const id of ["CLAUDE-006", "CHATGPT-001", "CHATGPT-002", "CHATGPT-003", "CHATGPT-004"]) assert.ok(failed(r, id), "expected failure " + id + " in " + ids(r));
  for (const f of r.findings) {
    assert.deepEqual(Object.keys(f).sort(), ["id", "message", "remediation", "severity", "target"]);
  }
});

test("target filter limits rule families", async () => {
  const claude = await runGate({ input: servers.bad.url, target: "claude" });
  assert.ok(claude.findings.every((f) => f.target === "claude"));
  const chatgpt = await runGate({ input: servers.bad.url, target: "chatgpt" });
  assert.ok(chatgpt.findings.every((f) => f.target === "chatgpt"));
  assert.equal(chatgpt.ok, false);
});

test("401 without resource_metadata fails CLAUDE-007", async () => {
  const r = await runGate({ input: servers.auth401.url, target: "claude" });
  assert.equal(r.ok, false);
  assert.ok(failed(r, "CLAUDE-007"));
});

test("401 with Bearer resource_metadata passes CLAUDE-007", async () => {
  const r = await runGate({ input: servers.auth401ok.url, target: "claude" });
  assert.equal(r.ok, true, JSON.stringify(r.findings));
  assert.ok(r.checks.some((c) => c.id === "CLAUDE-007" && c.severity === "pass"));
});

test("broken JSON-RPC server fails CLAUDE-002", async () => {
  const r = await runGate({ input: servers.broken.url, target: "all" });
  assert.equal(r.ok, false);
  assert.ok(failed(r, "CLAUDE-002"));
});

test("unreachable endpoint fails CLAUDE-002", async () => {
  const r = await runGate({ input: "http://127.0.0.1:9/mcp", target: "claude", timeoutMs: 2000 });
  assert.equal(r.ok, false);
  assert.ok(failed(r, "CLAUDE-002"));
});

test("HTTP on a non-local host fails CLAUDE-001", async () => {
  const r = await runGate({ input: "http://mcp.example.com/mcp", target: "claude", timeoutMs: 1500 });
  assert.ok(failed(r, "CLAUDE-001"));
});

test("latency over budget fails CHATGPT-005", async () => {
  const r = await runGate({ input: servers.slow.url, target: "chatgpt", latencyBudgetMs: 50 });
  assert.ok(failed(r, "CHATGPT-005"));
  const ok = await runGate({ input: servers.slow.url, target: "chatgpt" });
  assert.equal(ok.ok, true, JSON.stringify(ok.findings));
});

test("manifest privacy and support URLs", async () => {
  const good = await runGate({ input: servers.good.url, target: "claude", manifest: files["listing.valid.json"] });
  assert.equal(good.ok, true, JSON.stringify(good.findings));
  const bad = await runGate({ input: servers.good.url, target: "claude", manifest: files["listing.invalid.json"] });
  assert.ok(failed(bad, "CLAUDE-008"));
  assert.ok(failed(bad, "CLAUDE-009"));
});

test("registry manifests", async () => {
  const valid = await runGate({ input: files["server.valid.json"], target: "registry" });
  assert.equal(valid.ok, true, JSON.stringify(valid.findings));
  assert.equal(valid.score, 100);
  const pkg = await runGate({ input: files["server.package.json"] });
  assert.equal(pkg.ok, true, JSON.stringify(pkg.findings));

  const invalid = await runGate({ input: files["server.invalid.json"], target: "all" });
  assert.equal(invalid.ok, false);
  for (const id of ["REG-002", "REG-003", "REG-004", "REG-007"]) assert.ok(failed(invalid, id), "expected " + id + " in " + ids(invalid));

  const broken = await runGate({ input: files["server.broken.json"], target: "registry" });
  assert.ok(failed(broken, "REG-001"));

  const none = checkRegistry({ name: "com.example/x", version: "1.0.0", description: "x" });
  assert.ok(none.some((f) => f.id === "REG-005" && f.severity === "error"));
});

test("endpoint plus manifest runs live and registry checks", async () => {
  const r = await runGate({ input: servers.good.url, manifest: files["server.valid.json"] });
  assert.equal(r.ok, true, JSON.stringify(r.findings));
  assert.ok(r.checks.some((c) => c.id === "REG-002"));
  const bad = await runGate({ input: servers.good.url, manifest: files["server.invalid.json"] });
  assert.equal(bad.ok, false);
});

test("usage errors throw UsageError", async () => {
  await assert.rejects(runGate({ input: servers.good.url, target: "nope" }), UsageError);
  await assert.rejects(runGate({ input: "" }), UsageError);
  await assert.rejects(runGate({ input: join(dir, "does-not-exist.json") }), UsageError);
});

// ---------- CLI ----------

test("CLI --help and --version exit 0", async () => {
  const h = await cli(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /mcp-store-gate check <url-or-fixture>/);
  assert.match(h.stdout, /Exit codes/);
  const v = await cli(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
});

test("CLI exit 0 on passing server, text and JSON", async () => {
  const text = await cli(["check", servers.good.url]);
  assert.equal(text.code, 0, text.stdout + text.stderr);
  assert.match(text.stdout, /^PASS {2}score 100\/100/m);
  const json = await cli(["check", servers.good.url, "--json", "--target", "all"]);
  assert.equal(json.code, 0);
  const report = JSON.parse(json.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.score, 100);
  assert.equal(report.target, "all");
  assert.equal(typeof report.summary, "object");
  assert.deepEqual(report.findings, []);
});

test("CLI exit 1 on bad tools", async () => {
  const r = await cli(["check", servers.bad.url, "--json"]);
  assert.equal(r.code, 1);
  const report = JSON.parse(r.stdout);
  assert.equal(report.ok, false);
  assert.ok(report.findings.some((f) => f.id === "CLAUDE-006"));
  assert.ok(report.findings.some((f) => f.id === "CHATGPT-002"));
});

test("CLI exit 1 on 401 without resource_metadata and on broken JSON-RPC", async () => {
  assert.equal((await cli(["check", servers.auth401.url, "--target", "claude"])).code, 1);
  assert.equal((await cli(["check", servers.auth401ok.url, "--target", "claude"])).code, 0);
  const broken = await cli(["check", servers.broken.url]);
  assert.equal(broken.code, 1);
  assert.match(broken.stdout, /CLAUDE-002/);
});

test("CLI registry manifests exit codes", async () => {
  assert.equal((await cli(["check", files["server.valid.json"], "--target", "registry"])).code, 0);
  assert.equal((await cli(["check", servers.good.url, "--manifest", files["server.valid.json"], "--json"])).code, 0);
  const invalid = await cli(["check", files["server.invalid.json"], "--target", "registry", "--json"]);
  assert.equal(invalid.code, 1);
  assert.equal(JSON.parse(invalid.stdout).ok, false);
});

test("CLI exit 2 on usage errors", async () => {
  assert.equal((await cli(["check"])).code, 2);
  assert.equal((await cli(["frobnicate", servers.good.url])).code, 2);
  assert.equal((await cli(["check", servers.good.url, "--target", "nope"])).code, 2);
  assert.equal((await cli(["check", servers.good.url, "--bogus"])).code, 2);
  assert.equal((await cli(["check", servers.good.url, "--timeout", "abc"])).code, 2);
  assert.equal((await cli(["check", join(dir, "missing.json")])).code, 2);
  assert.equal((await cli(["check", files["server.valid.json"], "--target", "claude"])).code, 2);
});
