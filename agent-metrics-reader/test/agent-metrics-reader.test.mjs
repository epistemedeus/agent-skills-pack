// agent-metrics-reader tests. Local node:http mock Railway services only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { metricsUrl, normalizeMetrics, pollAll, formatTable } from "../lib.mjs";

const CLI = fileURLToPath(new URL("../cli.mjs", import.meta.url));
const TOKEN = "test-bearer-token";
const seen = { a: [], b: [] };

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

const base = (s) => `http://127.0.0.1:${s.address().port}`;

let svcA, svcB, svcC, deadUrl;

before(async () => {
  // Service A: nested traffic.external / traffic.qa
  svcA = await listen((req, res) => {
    seen.a.push({ url: req.url, qa: req.headers["x-pilot-qa"] });
    if (req.url !== "/api/metrics") return json(res, 404, { error: "not found" });
    json(res, 200, {
      service: "service-a",
      uptime_sec: 3600,
      traffic: {
        external: { requests: 120, unique_callers: 17, errors: 2, p95_ms: 84 },
        qa: { requests: 30, errors: 0 },
      },
    });
  });
  // Service B: flat external_requests / qa_requests, requires Bearer token
  svcB = await listen((req, res) => {
    seen.b.push({ url: req.url, auth: req.headers.authorization });
    if (req.url !== "/api/metrics") return json(res, 404, { error: "not found" });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(res, 401, { error: "unauthorized" });
    json(res, 200, { service: "service-b", external_requests: 80, qa_requests: 20, total_requests: 100, errors: 1, uptime_s: 7200 });
  });
  // Service C: HTTP 500
  svcC = await listen((req, res) => json(res, 500, { error: "boom" }));
  // A port that nothing listens on
  const tmp = await listen(() => {});
  deadUrl = base(tmp);
  await new Promise((r) => tmp.close(r));
});

after(async () => {
  await Promise.all([svcA, svcB, svcC].map((s) => new Promise((r) => s.close(r))));
});

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("metricsUrl appends /api/metrics and preserves it when present", () => {
  assert.equal(metricsUrl("https://svc.up.railway.app"), "https://svc.up.railway.app/api/metrics");
  assert.equal(metricsUrl("https://svc.up.railway.app/"), "https://svc.up.railway.app/api/metrics");
  assert.equal(metricsUrl("https://svc.up.railway.app/api/metrics"), "https://svc.up.railway.app/api/metrics");
  assert.equal(metricsUrl("https://svc.up.railway.app/api/metrics/"), "https://svc.up.railway.app/api/metrics");
  assert.equal(metricsUrl("svc.up.railway.app"), "https://svc.up.railway.app/api/metrics");
  assert.throws(() => metricsUrl("ftp://x"), /unsupported protocol/);
});

test("normalizeMetrics handles nested, flat, camelCase, and counts shapes", () => {
  const nested = normalizeMetrics({ traffic: { external: { requests: 120 }, qa: { requests: 30 } } });
  assert.equal(nested.external, 120);
  assert.equal(nested.qa, 30);
  assert.equal(nested.totalRequests, 150);
  assert.equal(nested.externalSharePct, 80);
  assert.equal(nested.qaSharePct, 20);

  const flat = normalizeMetrics({ externalRequests: 9, qaRequests: 1, totalRequests: 10 });
  assert.deepEqual([flat.external, flat.qa, flat.totalRequests, flat.externalSharePct], [9, 1, 10, 90]);

  const counts = normalizeMetrics({ counts: { external_requests: 3, internal_requests: 1 } });
  assert.deepEqual([counts.external, counts.qa, counts.totalRequests], [3, 1, 4]);

  const buckets = normalizeMetrics({ external: 7, synthetic: 3 });
  assert.deepEqual([buckets.external, buckets.qa, buckets.totalRequests], [7, 3, 10]);
});

test("normalizeMetrics reads native Plan 40 /api/metrics field names", () => {
  // 01-storegate-live-api: external event counters, QA excluded via X-Pilot-QA
  const storegate = normalizeMetrics({
    total_external_checks: 42, unique_hosts_scanned: 9, mcp_tools_list: 5, mcp_tools_call: 3,
    deep_patch_402s: 1, returning_caller_hashes: 2, by_ref: {}, uptime_s: 100,
  });
  assert.equal(storegate.external, 42);
  assert.equal(storegate.qa, 0);
  assert.equal(storegate.uniqueCallers, 9);

  // 07-schema-diff-mcp: total_requests with qa_excluded true
  const specdiff = normalizeMetrics({ service: "agent-spec-diff", uptime_sec: 50, total_requests: 64, diffs_run: 10, qa_excluded: true });
  assert.deepEqual([specdiff.external, specdiff.qa, specdiff.totalRequests, specdiff.uptimeSec], [64, 0, 64, 50]);

  // 09-receipt-oracle: total_requests plus qa_requests_excluded
  const oracle = normalizeMetrics({ service: "receipt-oracle", uptime_s: 9, total_requests: 90, qa_requests_excluded: 10, qa_excluded: true });
  assert.deepEqual([oracle.external, oracle.qa, oracle.totalRequests], [90, 10, 100]);
  assert.equal(oracle.externalSharePct, 90);
});

test("Service A nested traffic and Service B flat with Bearer auth: exit 0", async () => {
  const r = await runCli(["poll", base(svcA), `${base(svcB)}/api/metrics`, "--token", TOKEN, "--json"]);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.ok, true);
  assert.ok(!Number.isNaN(Date.parse(rep.polledAt)));
  assert.equal(rep.services.length, 2);
  const [a, b] = rep.services;
  assert.equal(a.name, "service-a");
  assert.deepEqual([a.external, a.qa, a.totalRequests, a.externalSharePct, a.errors, a.uniqueCallers], [120, 30, 150, 80, 2, 17]);
  assert.equal(b.name, "service-b");
  assert.deepEqual([b.external, b.qa, b.totalRequests, b.externalSharePct, b.errors], [80, 20, 100, 80, 1]);
  assert.deepEqual(
    [rep.totals.totalRequests, rep.totals.external, rep.totals.qa, rep.totals.externalSharePct, rep.totals.errors, rep.totals.healthy],
    [250, 200, 50, 80, 3, 2],
  );
  assert.ok(seen.a.every((s) => s.url === "/api/metrics" && s.qa === "1"));
  assert.ok(seen.b.some((s) => s.auth === `Bearer ${TOKEN}`));
});

test("Service B without token is reported unauthorized and exits 1", async () => {
  const r = await runCli(["poll", base(svcB), "--json"]);
  assert.equal(r.code, 1);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.ok, false);
  assert.equal(rep.services[0].status, "unauthorized");
  assert.equal(rep.services[0].httpStatus, 401);
});

test("Service C HTTP 500 and unreachable service: partial failure, exit 1", async () => {
  const r = await runCli(["poll", base(svcA), base(svcC), deadUrl, "--timeout", "2000"]);
  assert.equal(r.code, 1, r.stderr);
  const lines = r.stdout.split("\n");
  assert.match(lines[1], /\| Service\s+\| Status/);
  assert.match(r.stdout, /service-a\s+\| ok/);
  assert.match(r.stdout, /http-error \(500\)/);
  assert.match(r.stdout, /unreachable/);
  assert.match(r.stdout, /\| TOTAL\s+\| 1\/3 ok/);
  assert.match(r.stdout, /Result: attention needed/);

  const j = await runCli(["poll", base(svcA), base(svcC), deadUrl, "--json"]);
  const rep = JSON.parse(j.stdout);
  assert.equal(rep.totals.healthy, 1);
  assert.equal(rep.totals.failing, 2);
  assert.equal(rep.totals.external, 120);
  assert.equal(rep.services[2].status, "unreachable");
});

test("--services file input and --min-external threshold", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "amr-"));
  const file = path.join(dir, "services.json");
  await writeFile(file, JSON.stringify({ services: [{ name: "A", url: base(svcA) }, { name: "B", url: base(svcB), token: TOKEN }] }));

  const pass = await runCli(["poll", "--services", file, "--min-external", "200", "--json"]);
  assert.equal(pass.code, 0, pass.stderr + pass.stdout);
  const rep = JSON.parse(pass.stdout);
  assert.deepEqual(rep.services.map((s) => s.name), ["A", "B"]);
  assert.equal(rep.totals.external, 200);
  assert.equal(rep.totals.belowMinExternal, false);

  const fail = await runCli(["poll", "--services", file, "--min-external", "201"]);
  assert.equal(fail.code, 1);
  assert.match(fail.stdout, /below --min-external 201/);

  const arrayFile = path.join(dir, "array.json");
  await writeFile(arrayFile, JSON.stringify([base(svcA)]));
  const arr = await runCli(["poll", "--services", arrayFile]);
  assert.equal(arr.code, 0, arr.stderr);
  assert.match(arr.stdout, /Result: all services healthy/);

  const bad = path.join(dir, "bad.json");
  await writeFile(bad, "{not json");
  assert.equal((await runCli(["poll", "--services", bad])).code, 2);
});

test("library pollAll marks timeout", async () => {
  const slow = await listen((req, res) => setTimeout(() => json(res, 200, {}), 500));
  try {
    const rep = await pollAll([base(slow)], { timeoutMs: 50 });
    assert.equal(rep.ok, false);
    assert.equal(rep.services[0].status, "timeout");
    assert.match(formatTable(rep), /timeout/);
  } finally {
    slow.closeAllConnections?.();
    await new Promise((r) => slow.close(r));
  }
});

test("CLI --help, --version, and usage errors", async () => {
  const help = await runCli(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /agent-metrics-reader poll/);
  assert.match(help.stdout, /--min-external/);

  const version = await runCli(["--version"]);
  assert.equal(version.code, 0);
  assert.equal(version.stdout.trim(), "1.0.0");

  const none = await runCli(["poll"]);
  assert.equal(none.code, 2);

  const noArgs = await runCli([]);
  assert.equal(noArgs.code, 2);

  const unknown = await runCli(["frobnicate", base(svcA)]);
  assert.equal(unknown.code, 2);

  const badFlag = await runCli(["poll", base(svcA), "--nope"]);
  assert.equal(badFlag.code, 2);

  const badMin = await runCli(["poll", base(svcA), "--min-external", "abc"]);
  assert.equal(badMin.code, 2);
});
