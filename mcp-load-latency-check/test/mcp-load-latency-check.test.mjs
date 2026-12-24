import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { percentile, computeStats, parseRpcPayload, healthzUrl } from "../lib.mjs";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");
const servers = [];

after(async () => {
  for (const s of servers) {
    s.closeAllConnections?.();
    await new Promise((r) => s.close(r));
  }
});

function runCli(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Mock MCP server. opts: { sse, delay, session, status, rpcError, failEvery, healthzStatus }
async function mockMcp(opts = {}) {
  const state = { total: 0, inflight: 0, maxInflight: 0, requests: [], healthz: 0 };
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const n = ++state.total;
    state.inflight++;
    state.maxInflight = Math.max(state.maxInflight, state.inflight);
    state.requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    try {
      const delay = typeof opts.delay === "function" ? opts.delay(n) : opts.delay || 0;
      if (delay) await sleep(delay);
      if (req.method === "GET" && req.url === "/healthz") {
        state.healthz++;
        res.writeHead(opts.healthzStatus || 200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (opts.status && opts.status !== 200) {
        res.writeHead(opts.status, { "content-type": "text/plain" });
        res.end("nope");
        return;
      }
      const msg = JSON.parse(body || "{}");
      const headers = {};
      if (opts.session) headers["mcp-session-id"] = "sess-abc-123";
      let reply;
      if ((opts.rpcError) || (opts.failEvery && n % opts.failEvery === 0)) {
        reply = { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } };
      } else {
        const result = msg.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "mock", version: "0" } }
          : msg.method === "tools/list" ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] } : {};
        reply = { jsonrpc: "2.0", id: msg.id, result };
      }
      if (opts.sse) {
        res.writeHead(200, { ...headers, "content-type": "text/event-stream" });
        res.end(`event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\nevent: message\ndata: ${JSON.stringify(reply)}\n\n`);
      } else {
        res.writeHead(200, { ...headers, "content-type": "application/json" });
        res.end(JSON.stringify(reply));
      }
    } finally {
      state.inflight--;
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, state };
}

// ---------- unit: percentile math ----------

test("percentile uses nearest rank", () => {
  const s = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  assert.equal(percentile(s, 50), 50);
  assert.equal(percentile(s, 95), 100);
  assert.equal(percentile(s, 99), 100);
  assert.equal(percentile(s, 90), 90);
  const t = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(t, 50), 50);
  assert.equal(percentile(t, 95), 95);
  assert.equal(percentile(t, 99), 99);
  assert.equal(percentile([42], 99), 42);
  assert.equal(percentile([], 50), null);
});

test("computeStats reports exact min, mean, percentiles, max, error rate, histogram", () => {
  const samples = [5, 1, 3, 2, 4].map((ms) => ({ ms, ok: true, status: 200 }));
  samples.push({ ms: 9, ok: false, status: 500, error: "http_500" });
  samples.push({ ms: 7, ok: false, status: null, error: "timeout" });
  const st = computeStats(samples);
  assert.equal(st.count, 7);
  assert.equal(st.ok, 5);
  assert.equal(st.errors, 2);
  assert.equal(st.errorRate, 0.2857);
  assert.deepEqual(st.latencyMs, { min: 1, mean: 4.429, p50: 4, p95: 9, p99: 9, max: 9 });
  assert.deepEqual(st.statusHistogram, { 200: 5, 500: 1, no_response: 1 });
  assert.deepEqual(st.errorKinds, { http_500: 1, timeout: 1 });
});

test("parseRpcPayload reads JSON, JSON arrays, and SSE data lines", () => {
  assert.deepEqual(parseRpcPayload('{"jsonrpc":"2.0","id":3,"result":{}}', "application/json", 3).result, {});
  assert.equal(parseRpcPayload('[{"jsonrpc":"2.0","id":4,"result":{"a":1}}]', "application/json", 4).result.a, 1);
  const sse = 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/x"}\n\ndata: {"jsonrpc":"2.0",\ndata: "id":5,"result":{"ok":true}}\n\n';
  assert.equal(parseRpcPayload(sse, "text/event-stream", 5).result.ok, true);
  assert.equal(parseRpcPayload("not json", "text/plain", 1), null);
});

test("healthzUrl maps MCP paths to the origin /healthz", () => {
  assert.equal(healthzUrl(new URL("https://a.example/mcp")).href, "https://a.example/healthz");
  assert.equal(healthzUrl(new URL("https://a.example/mcp/")).href, "https://a.example/healthz");
  assert.equal(healthzUrl(new URL("https://a.example/")).href, "https://a.example/healthz");
  assert.equal(healthzUrl(new URL("https://a.example/x/mcp?y=1")).href, "https://a.example/x/healthz");
});

// ---------- CLI: help and version ----------

test("--help prints usage and exits 0", async () => {
  const r = await runCli(["--help"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Usage:/);
  assert.match(r.stdout, /--max-p95-ms/);
  assert.match(r.stdout, /--concurrency/);
});

test("--version prints 1.0.0 and exits 0", async () => {
  const r = await runCli(["--version"]);
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), "1.0.0");
});

// ---------- CLI: usage errors exit 2 ----------

test("invalid arguments exit 2", async () => {
  const cases = [
    ["not-a-url"],
    ["ftp://example.com/mcp"],
    ["http://127.0.0.1:1/mcp", "--requests", "0"],
    ["http://127.0.0.1:1/mcp", "--requests", "abc"],
    ["http://127.0.0.1:1/mcp", "--concurrency", "-1"],
    ["http://127.0.0.1:1/mcp", "--method", "delete"],
    ["http://127.0.0.1:1/mcp", "--max-error-rate", "1.5"],
    ["http://127.0.0.1:1/mcp", "--max-p95-ms", "-3"],
    ["http://127.0.0.1:1/mcp", "--header", "no-colon"],
    ["http://127.0.0.1:1/mcp", "--bogus"],
    ["http://127.0.0.1:1/mcp", "--requests"],
  ];
  for (const c of cases) {
    const r = await runCli(c);
    assert.equal(r.code, 2, "expected exit 2 for " + JSON.stringify(c) + ", got " + r.code + " " + r.stderr);
  }
});

test("--json usage error returns JSON with exitCode 2", async () => {
  const r = await runCli(["--json", "http://127.0.0.1:1/mcp", "--requests", "x"]);
  assert.equal(r.code, 2);
  const j = JSON.parse(r.stdout);
  assert.equal(j.exitCode, 2);
  assert.equal(j.verdict, "ERROR");
});

// ---------- CLI: benchmark behavior ----------

test("default run: initialize over JSON, PASS, text table, QA header on every probe", async () => {
  const m = await mockMcp();
  const r = await runCli([m.url]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Latency \(ms\)/);
  assert.match(r.stdout, /p99/);
  assert.match(r.stdout, /Verdict:\s+PASS/);
  assert.equal(m.state.total, 11, "1 warmup + 10 measured");
  for (const q of m.state.requests) {
    assert.equal(q.headers["x-pilot-qa"], "1");
    assert.equal(q.method, "POST");
    assert.match(q.headers.accept, /application\/json, text\/event-stream/);
    assert.equal(JSON.parse(q.body).method, "initialize");
  }
});

test("--json prints machine-readable report with all stats", async () => {
  const m = await mockMcp();
  const r = await runCli([m.url, "--requests", "5", "--warmup", "0", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.tool, "mcp-load-latency-check");
  assert.equal(j.verdict, "PASS");
  assert.equal(j.exitCode, 0);
  assert.equal(j.count, 5);
  assert.equal(j.ok, 5);
  assert.equal(j.errors, 0);
  assert.equal(j.errorRate, 0);
  for (const k of ["min", "mean", "p50", "p95", "p99", "max"]) assert.equal(typeof j.latencyMs[k], "number", k);
  assert.ok(j.latencyMs.min <= j.latencyMs.p50 && j.latencyMs.p50 <= j.latencyMs.max);
  assert.ok(j.rps > 0);
  assert.deepEqual(j.statusHistogram, { 200: 5 });
  assert.equal(j.protocolVersion, "2025-06-18");
  assert.equal(m.state.total, 5);
});

test("warmup requests are excluded from stats", async () => {
  // First 3 requests (warmup) are slow; measured requests are fast.
  const m = await mockMcp({ delay: (n) => (n <= 3 ? 250 : 0) });
  const r = await runCli([m.url, "--requests", "4", "--warmup", "3", "--concurrency", "1", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(m.state.total, 7);
  assert.equal(j.warmup.requests, 3);
  assert.equal(j.count, 4);
  assert.ok(j.latencyMs.max < 200, "warmup latency leaked into stats: max " + j.latencyMs.max);
});

test("concurrency caps in-flight requests", async () => {
  const m = await mockMcp({ delay: 40 });
  const r = await runCli([m.url, "--requests", "12", "--warmup", "0", "--concurrency", "4", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(m.state.total, 12);
  assert.ok(m.state.maxInflight <= 4, "max in flight " + m.state.maxInflight);
  assert.ok(m.state.maxInflight >= 3, "expected parallel load, max in flight " + m.state.maxInflight);
});

test("concurrency 1 is strictly serial", async () => {
  const m = await mockMcp({ delay: 10 });
  const r = await runCli([m.url, "--requests", "4", "--warmup", "1", "--concurrency", "1", "--json"]);
  assert.equal(r.code, 0);
  assert.equal(m.state.maxInflight, 1);
});

test("SSE responses are parsed as success", async () => {
  const m = await mockMcp({ sse: true });
  const r = await runCli([m.url, "--requests", "4", "--warmup", "1", "--method", "tools/list", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, 4);
  assert.equal(j.method, "tools/list");
  assert.equal(JSON.parse(m.state.requests[0].body).method, "tools/list");
});

test("captures Mcp-Session-Id and replays it on later probes", async () => {
  const m = await mockMcp({ session: true });
  const r = await runCli([m.url, "--requests", "3", "--warmup", "1", "--concurrency", "1", "--json"]);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.stdout);
  assert.equal(j.sessionId, "sess-abc-123");
  assert.equal(m.state.requests[0].headers["mcp-session-id"], undefined);
  assert.equal(m.state.requests[3].headers["mcp-session-id"], "sess-abc-123");
});

test("ping method sends JSON-RPC ping", async () => {
  const m = await mockMcp();
  const r = await runCli([m.url, "--requests", "2", "--method", "ping", "--json"]);
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(m.state.requests[0].body).method, "ping");
});

test("healthz method issues GET /healthz", async () => {
  const m = await mockMcp();
  const r = await runCli([m.url, "--requests", "3", "--method", "healthz", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, 3);
  assert.equal(j.probeUrl, m.url.replace(/\/mcp$/, "/healthz"));
  assert.equal(m.state.healthz, 4);
  assert.equal(m.state.requests[0].method, "GET");
  assert.equal(m.state.requests[0].headers["x-pilot-qa"], "1");
});

test("custom --header is sent", async () => {
  const m = await mockMcp();
  const r = await runCli([m.url, "--requests", "2", "--header", "X-Tenant: acme", "--header=Authorization: Bearer t0k"]);
  assert.equal(r.code, 0);
  assert.equal(m.state.requests[0].headers["x-tenant"], "acme");
  assert.equal(m.state.requests[0].headers.authorization, "Bearer t0k");
});

// ---------- CLI: SLO thresholds ----------

test("SLO pass when p95 and p99 are within limits", async () => {
  const m = await mockMcp({ delay: 5 });
  const r = await runCli([m.url, "--requests", "5", "--max-p95-ms", "5000", "--max-p99-ms", "5000", "--max-error-rate", "0", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, "PASS");
  assert.deepEqual(j.breaches, []);
  assert.equal(j.sloChecks.length, 4);
});

test("SLO fail on p95 breach exits 1", async () => {
  const m = await mockMcp({ delay: 60 });
  const r = await runCli([m.url, "--requests", "4", "--warmup", "0", "--max-p95-ms", "20", "--json"]);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, "FAIL");
  assert.deepEqual(j.breaches, ["p95"]);
});

test("SLO fail on p99 breach exits 1 in text mode", async () => {
  const m = await mockMcp({ delay: 60 });
  const r = await runCli([m.url, "--requests", "4", "--warmup", "0", "--max-p99-ms", "20"]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /\[FAIL\] p99 <= 20/);
  assert.match(r.stdout, /Verdict:\s+FAIL \(p99\)/);
});

test("error rate within --max-error-rate passes, above it fails", async () => {
  const okRun = await mockMcp({ failEvery: 4 });
  const a = await runCli([okRun.url, "--requests", "8", "--warmup", "0", "--max-error-rate", "0.25", "--json"]);
  const ja = JSON.parse(a.stdout);
  assert.equal(ja.errors, 2);
  assert.equal(ja.errorRate, 0.25);
  assert.equal(a.code, 0, a.stdout);

  const badRun = await mockMcp({ failEvery: 2 });
  const b = await runCli([badRun.url, "--requests", "8", "--warmup", "0", "--max-error-rate", "0.25", "--json"]);
  const jb = JSON.parse(b.stdout);
  assert.equal(jb.errorRate, 0.5);
  assert.equal(b.code, 1);
  assert.deepEqual(jb.breaches, ["errorRate"]);
  assert.equal(jb.errorKinds.jsonrpc_error_32601 ?? jb.errorKinds["jsonrpc_error_-32601"], 4);
});

// ---------- CLI: error handling ----------

test("HTTP 500 responses count as errors and all-failed exits 1", async () => {
  const m = await mockMcp({ status: 500 });
  const r = await runCli([m.url, "--requests", "3", "--warmup", "0", "--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(j.errors, 3);
  assert.equal(j.errorRate, 1);
  assert.deepEqual(j.statusHistogram, { 500: 3 });
  assert.deepEqual(j.breaches, ["atLeastOneSuccess"]);
});

test("JSON-RPC error responses count as errors", async () => {
  const m = await mockMcp({ rpcError: true });
  const r = await runCli([m.url, "--requests", "3", "--warmup", "0", "--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(j.errors, 3);
  assert.deepEqual(j.statusHistogram, { 200: 3 });
});

test("timeouts count as errors", async () => {
  const m = await mockMcp({ delay: 400 });
  const r = await runCli([m.url, "--requests", "2", "--warmup", "0", "--timeout", "50", "--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(j.errors, 2);
  assert.equal(j.errorKinds.timeout, 2);
  assert.deepEqual(j.statusHistogram, { no_response: 2 });
});

test("connection refused counts as network error", async () => {
  const r = await runCli(["http://127.0.0.1:1/mcp", "--requests", "2", "--warmup", "0", "--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(j.errors, 2);
  assert.ok(Object.keys(j.errorKinds).some((k) => k.startsWith("network_error")));
});
