// claude-connector-preflight tests. node:test + local node:http mock servers, zero dependencies.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");

function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const GOOD_TOOLS = [
  {
    name: "search_docs",
    title: "Search Docs",
    description: "Search the documentation index by keyword.",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "get_page",
    title: "Get Page",
    description: "Fetch one documentation page by slug.",
    inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

function readBody(req) {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => resolve(b));
  });
}

// Starts a mock connector. opts controls behavior and records requests in log.
async function startMock(opts = {}) {
  const log = [];
  const server = http.createServer(async (req, res) => {
    const base = "http://127.0.0.1:" + server.address().port;
    const url = new URL(req.url, base);
    const body = await readBody(req);
    log.push({ method: req.method, path: url.pathname, headers: req.headers, body });
    const json = (status, obj, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(obj));
    };

    if (req.method === "GET" && url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return json(200, {
        resource: opts.prmResource ? opts.prmResource(base) : base + "/mcp",
        authorization_servers: [base],
        bearer_methods_supported: ["header"],
      });
    }
    if (req.method === "GET" && (url.pathname === "/.well-known/oauth-authorization-server" || url.pathname === "/.well-known/openid-configuration")) {
      const meta = {
        issuer: base,
        authorization_endpoint: base + "/authorize",
        token_endpoint: base + "/token",
        response_types_supported: ["code"],
        code_challenge_methods_supported: opts.noPkce ? ["plain"] : ["S256"],
      };
      if (!opts.noDcr) meta.registration_endpoint = base + "/register";
      return json(200, meta);
    }
    if (url.pathname !== "/mcp") {
      res.writeHead(404);
      return res.end();
    }
    if (opts.oauth && !req.headers.authorization) {
      res.writeHead(401, { "www-authenticate": 'Bearer realm="mcp", resource_metadata="' + base + '/.well-known/oauth-protected-resource"' });
      return res.end();
    }
    if (req.method === "DELETE") {
      res.writeHead(opts.deleteStatus ?? 204);
      return res.end();
    }
    let msg = {};
    try { msg = JSON.parse(body); } catch {}
    const sessionHeaders = opts.session ? { "mcp-session-id": "sess-123" } : {};
    if (msg.method === "initialize") {
      const result = { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1.0.0" } } };
      if (opts.sse) {
        res.writeHead(200, { "content-type": "text/event-stream", ...sessionHeaders });
        return res.end("event: message\ndata: " + JSON.stringify(result) + "\n\n");
      }
      return json(200, result, sessionHeaders);
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202);
      return res.end();
    }
    if (msg.method === "tools/list") {
      const result = { jsonrpc: "2.0", id: msg.id, result: { tools: opts.tools ?? GOOD_TOOLS } };
      if (opts.sse) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        return res.end(": keepalive\n\nevent: message\ndata: " + JSON.stringify(result) + "\n\n");
      }
      return json(200, result);
    }
    return json(200, { jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32601, message: "Method not found" } });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port;
  return { base, url: base + "/mcp", log, close: () => new Promise((r) => server.close(r)) };
}

async function withMock(opts, fn) {
  const m = await startMock(opts);
  try {
    return await fn(m);
  } finally {
    await m.close();
  }
}

const ids = (report, severity = "error") => report.findings.filter((f) => f.severity === severity).map((f) => f.id);

test("clean open Streamable HTTP server with session is READY, exit 0", async () => {
  await withMock({ session: true }, async (m) => {
    const r = await runCli(["check", m.url, "--json"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const report = JSON.parse(r.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.verdict, "READY");
    assert.equal(report.authRequired, false);
    assert.equal(report.sessionId, "sess-123");
    assert.equal(report.toolCount, 2);
    assert.equal(report.stages.lifecycle.status, "PASS");
    assert.equal(report.stages.tools.status, "PASS");
    assert.deepEqual(report.findings, []);
    const methods = m.log.map((l) => l.method + " " + (l.body ? JSON.parse(l.body).method ?? "" : ""));
    assert.ok(methods.includes("POST notifications/initialized"));
    assert.ok(methods.includes("POST tools/list"));
    assert.ok(methods.includes("DELETE "), "session teardown DELETE sent");
    const tl = m.log.find((l) => l.body && JSON.parse(l.body).method === "tools/list");
    assert.equal(tl.headers["mcp-session-id"], "sess-123");
    assert.match(tl.headers.accept, /application\/json, text\/event-stream/);
  });
});

test("clean OAuth 2.1 server without token: discovery READY, lifecycle skipped", async () => {
  await withMock({ oauth: true }, async (m) => {
    const r = await runCli(["check", m.url, "--json"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const report = JSON.parse(r.stdout);
    assert.equal(report.verdict, "READY");
    assert.equal(report.authRequired, true);
    assert.equal(report.stages.oauth.status, "PASS");
    assert.equal(report.stages.lifecycle.status, "SKIP");
    assert.equal(report.stages.tools.status, "SKIP");
    for (const id of ["CC-OAUTH-401", "CC-PRM", "CC-PRM-SLASH", "CC-AS", "CC-AS-PKCE", "CC-DCR"]) {
      assert.ok(report.checks.some((c) => c.id === id && c.status === "pass"), id + " passes");
    }
  });
});

test("clean OAuth 2.1 server with --token runs full lifecycle and sends the bearer", async () => {
  await withMock({ oauth: true, session: true }, async (m) => {
    const r = await runCli(["check", m.url, "--token", "test-access-token", "--json"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const report = JSON.parse(r.stdout);
    assert.equal(report.verdict, "READY");
    assert.equal(report.tokenUsed, true);
    assert.equal(report.stages.oauth.status, "PASS");
    assert.equal(report.stages.lifecycle.status, "PASS");
    assert.equal(report.stages.tools.status, "PASS");
    assert.equal(report.toolCount, 2);
    const authed = m.log.filter((l) => l.path === "/mcp" && l.headers.authorization);
    assert.ok(authed.length >= 3);
    for (const l of authed) assert.equal(l.headers.authorization, "Bearer test-access-token");
  });
});

test("PRM trailing-slash mismatch is BLOCKED with CC-PRM-SLASH", async () => {
  await withMock({ oauth: true, prmResource: (base) => base + "/mcp/" }, async (m) => {
    const r = await runCli(["check", m.url, "--json"]);
    assert.equal(r.code, 1);
    const report = JSON.parse(r.stdout);
    assert.equal(report.verdict, "BLOCKED");
    assert.ok(ids(report).includes("CC-PRM-SLASH"));
    assert.equal(report.stages.oauth.status, "FAIL");
  });
});

test("missing S256 PKCE is BLOCKED with CC-AS-PKCE", async () => {
  await withMock({ oauth: true, noPkce: true }, async (m) => {
    const r = await runCli(["check", m.url, "--json"]);
    assert.equal(r.code, 1);
    assert.ok(ids(JSON.parse(r.stdout)).includes("CC-AS-PKCE"));
  });
});

test("missing DCR registration_endpoint is BLOCKED with CC-DCR", async () => {
  await withMock({ oauth: true, noDcr: true }, async (m) => {
    const r = await runCli(["check", m.url, "--json"]);
    assert.equal(r.code, 1);
    assert.ok(ids(JSON.parse(r.stdout)).includes("CC-DCR"));
  });
});

test("missing tool title or boolean annotations is BLOCKED with CC-TITLE / CC-ANNOT", async () => {
  const noTitle = GOOD_TOOLS.map(({ title, ...rest }) => rest);
  await withMock({ tools: noTitle }, async (m) => {
    const r = await runCli(["check", m.url, "--json"]);
    assert.equal(r.code, 1);
    assert.ok(ids(JSON.parse(r.stdout)).includes("CC-TITLE"));
  });
  const partialAnn = GOOD_TOOLS.map((t) => ({ ...t, annotations: { readOnlyHint: true, destructiveHint: false } }));
  await withMock({ tools: partialAnn }, async (m) => {
    const r = await runCli(["check", m.url, "--json"]);
    assert.equal(r.code, 1);
    const report = JSON.parse(r.stdout);
    assert.ok(ids(report).includes("CC-ANNOT"));
    assert.equal(report.stages.tools.status, "FAIL");
  });
});

test("missing additionalProperties: false is BLOCKED with CC-SCHEMA", async () => {
  const open = GOOD_TOOLS.map((t) => ({ ...t, inputSchema: { type: "object", properties: { q: { type: "string" } } } }));
  await withMock({ tools: open }, async (m) => {
    const r = await runCli(["check", m.url, "--json"]);
    assert.equal(r.code, 1);
    assert.ok(ids(JSON.parse(r.stdout)).includes("CC-SCHEMA"));
  });
  const nested = GOOD_TOOLS.map((t) => ({ ...t, inputSchema: { type: "object", properties: { filter: { type: "object", properties: {} } }, additionalProperties: false } }));
  await withMock({ tools: nested }, async (m) => {
    const r = await runCli(["check", m.url, "--json"]);
    assert.equal(r.code, 1);
    assert.match(JSON.parse(r.stdout).findings.find((f) => f.id === "CC-SCHEMA").message, /inputSchema\.properties\.filter/);
  });
});

test("SSE (text/event-stream) responses are parsed", async () => {
  await withMock({ sse: true }, async (m) => {
    const r = await runCli(["check", m.url, "--json"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const report = JSON.parse(r.stdout);
    assert.equal(report.verdict, "READY");
    assert.equal(report.toolCount, 2);
    assert.match(report.checks.find((c) => c.id === "CC-INIT").message, /over SSE/);
  });
});

test("DELETE answering 405 is accepted", async () => {
  await withMock({ session: true, deleteStatus: 405 }, async (m) => {
    const r = await runCli(["check", m.url, "--json"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.ok(JSON.parse(r.stdout).checks.some((c) => c.id === "CC-DELETE" && c.status === "pass"));
  });
});

test("offline fixtures: compact open, OAuth recorded, and text output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ccp-"));
  const open = join(dir, "open.json");
  await writeFile(open, JSON.stringify({ url: "https://connector.example.com/mcp", tools: GOOD_TOOLS }));
  let r = await runCli(["check", open, "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  let report = JSON.parse(r.stdout);
  assert.equal(report.source, "fixture");
  assert.equal(report.verdict, "READY");

  const oauth = join(dir, "oauth.json");
  await writeFile(oauth, JSON.stringify({
    url: "https://connector.example.com/mcp",
    initialize: { status: 401, headers: { "WWW-Authenticate": 'Bearer resource_metadata="https://connector.example.com/.well-known/oauth-protected-resource"' } },
    prm: { resource: "https://connector.example.com/mcp", authorization_servers: ["https://auth.example.com"] },
    as: {
      issuer: "https://auth.example.com",
      authorization_endpoint: "https://auth.example.com/authorize",
      token_endpoint: "https://auth.example.com/token",
      code_challenge_methods_supported: ["S256"],
      registration_endpoint: "https://auth.example.com/register",
    },
    authenticatedInitialize: { status: 200, headers: { "mcp-session-id": "abc" }, body: { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fx", version: "1" } } } },
    toolsList: { status: 200, headers: { "content-type": "text/event-stream" }, bodyText: "event: message\ndata: " + JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: GOOD_TOOLS } }) + "\n\n" },
    delete: { status: 200 },
  }));
  r = await runCli(["check", oauth]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Verdict: READY/);
  assert.match(r.stdout, /offline fixture/);

  r = await runCli(["check", oauth, "--token", "abc", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  report = JSON.parse(r.stdout);
  assert.equal(report.stages.lifecycle.status, "PASS");
  assert.equal(report.toolCount, 2);

  const bad = join(dir, "bad.json");
  await writeFile(bad, JSON.stringify({ url: "http://connector.example.com/mcp", tools: GOOD_TOOLS }));
  r = await runCli(["check", bad, "--json"]);
  assert.equal(r.code, 1);
  assert.ok(ids(JSON.parse(r.stdout)).includes("CC-HTTPS"));
});

test("--help and --version exit 0", async () => {
  let r = await runCli(["--help"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /claude-connector-preflight check <url-or-fixture>/);
  assert.match(r.stdout, /--token <bearer>/);
  r = await runCli(["--version"]);
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), "1.0.0");
});

test("usage and runtime errors exit 2", async () => {
  for (const args of [[], ["check"], ["frobnicate", "x"], ["check", "x", "--bogus"], ["check", "ftp://example.com/mcp"], ["check", "./does-not-exist.json"], ["check", "http://127.0.0.1:1/mcp", "--timeout", "0"], ["check", "x", "y"]]) {
    const r = await runCli(args);
    assert.equal(r.code, 2, JSON.stringify(args) + " -> " + r.code + " " + r.stderr);
  }
  const m = await startMock();
  await m.close();
  const r = await runCli(["check", m.url, "--timeout", "2000"]);
  assert.equal(r.code, 2, "unreachable endpoint is a runtime error");
});
