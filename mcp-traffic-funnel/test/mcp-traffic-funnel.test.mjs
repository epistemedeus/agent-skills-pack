// mcp-traffic-funnel tests. Local node:http mock /api/metrics servers and snapshot files only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { metricsUrl, normalizeMetrics, toUnits, fromUnits, buildReport } from "../lib.mjs";

const CLI = fileURLToPath(new URL("../cli.mjs", import.meta.url));
const seen = [];

const STORE_GATE_LIKE = {
  service: "storegate-live-api",
  total_external_checks: 200,
  unique_hosts_scanned: 40,
  mcp_tools_list: 80,
  mcp_tools_call: 20,
  deep_patch_402s: 10,
  qa_requests_excluded: 15,
  excludes_header: "X-Pilot-QA: 1",
};

const ANALYTICS_LIKE = {
  service: "analytics-svc",
  total_external_requests: 1000,
  funnel: { discovery: 500, initialize: 250, "tools/list": 200, "tools/call": 50, "402_challenge": 40, paid_conversion: 10 },
  revenue: {
    usd: { amount: "49.00", settlements: 2 },
    usdc: { atomic: "1234567", settlements: 7 },
    xno: "0.250000",
    sats: 4200,
  },
};

const ROUTES_LIKE = {
  service: "agent-spec-diff",
  total_requests: 300,
  routes: { "GET /.well-known/mcp.json": 30, "GET /": 10, "GET /llms.txt": 10, "POST /mcp": 120, "GET /robots.txt": 5 },
  mcp_methods: { initialize: 40, "tools/list": 30, "tools/call": 12 },
  mcp_tools: { snapshot_endpoint: 7, explain_breaking_change: 5 },
  watch_402_issued: 6,
  settled_usdc_atomic: "2500000",
  qa_excluded: true,
};

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function listen(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
}
const base = (s) => "http://127.0.0.1:" + s.address().port;

function run(args, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { ...opts });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const CUR_RX = {
  USD: /\bUSD\b/,
  USDC: /\bUSDC\b/,
  XNO: /\bXNO\b/,
  sats: /\bsats\b/i,
};
function mixedCurrencyLines(text) {
  return text.split("\n").filter((l) => Object.values(CUR_RX).filter((rx) => rx.test(l)).length >= 2);
}

let a, b, c, err500, badJson, deadUrl, dir;

before(async () => {
  a = await listen((req, res) => {
    seen.push({ url: req.url, qa: req.headers["x-pilot-qa"] });
    if (req.url !== "/api/metrics") return json(res, 404, { error: "not found" });
    json(res, 200, STORE_GATE_LIKE);
  });
  b = await listen((req, res) => {
    seen.push({ url: req.url, qa: req.headers["x-pilot-qa"] });
    json(res, 200, ANALYTICS_LIKE);
  });
  c = await listen((req, res) => {
    seen.push({ url: req.url, qa: req.headers["x-pilot-qa"] });
    json(res, 200, ROUTES_LIKE);
  });
  err500 = await listen((req, res) => json(res, 500, { error: "boom" }));
  badJson = await listen((req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("not json");
  });
  const tmp = await listen(() => {});
  deadUrl = base(tmp);
  await new Promise((r) => tmp.close(r));
  dir = await mkdtemp(path.join(tmpdir(), "mtf-"));
});

after(async () => {
  for (const s of [a, b, c, err500, badJson]) await new Promise((r) => s.close(r));
});

const counts = (funnel) => Object.fromEntries(funnel.map((f) => [f.stage, f.count]));
const conv = (funnel) => Object.fromEntries(funnel.map((f) => [f.stage, f.step_conversion_pct]));

test("metricsUrl appends /api/metrics to base URLs and keeps it when present", () => {
  assert.equal(metricsUrl("https://svc.example.com"), "https://svc.example.com/api/metrics");
  assert.equal(metricsUrl("https://svc.example.com/"), "https://svc.example.com/api/metrics");
  assert.equal(metricsUrl("https://svc.example.com/api/metrics"), "https://svc.example.com/api/metrics");
  assert.equal(metricsUrl("http://127.0.0.1:8080/base/"), "http://127.0.0.1:8080/base/api/metrics");
});

test("single endpoint funnel and step conversion math", async () => {
  const r = await run(["report", base(b), "--format", "json"]);
  assert.equal(r.code, 0, r.stderr);
  const rep = JSON.parse(r.stdout);
  const s = rep.services[0];
  assert.equal(s.name, "analytics-svc");
  assert.deepEqual(counts(s.funnel), { discovery: 500, initialize: 250, tools_list: 200, tools_call: 50, paid_402_challenges: 40, settled_payments: 10 });
  assert.deepEqual(conv(s.funnel), { discovery: null, initialize: 50, tools_list: 80, tools_call: 25, paid_402_challenges: 80, settled_payments: 25 });
});

test("storegate-like schema: external checks, tool counters, deep patch 402s", async () => {
  const r = await run(["report", base(a), "--format", "json"]);
  assert.equal(r.code, 0, r.stderr);
  const s = JSON.parse(r.stdout).services[0];
  assert.equal(s.external, 200);
  assert.equal(s.qa_excluded, 15);
  const k = counts(s.funnel);
  assert.equal(k.tools_list, 80);
  assert.equal(k.tools_call, 20);
  assert.equal(k.paid_402_challenges, 10);
  assert.equal(conv(s.funnel).tools_call, 25);
});

test("routes schema: discovery from well-known, root, llms.txt; methods map; settled atomic USDC", async () => {
  const r = await run(["report", base(c), "--format", "json"]);
  assert.equal(r.code, 0, r.stderr);
  const s = JSON.parse(r.stdout).services[0];
  assert.deepEqual(counts(s.funnel), { discovery: 50, initialize: 40, tools_list: 30, tools_call: 12, paid_402_challenges: 6, settled_payments: 0 });
  assert.equal(s.external, 300);
  assert.equal(s.traffic_basis, "total_with_qa_excluded");
  const usdc = s.revenue.find((x) => x.currency === "USDC");
  assert.equal(usdc.amount, "2.500000");
  assert.equal(usdc.atomic, "2500000");
});

test("live polls send the X-Pilot-QA: 1 header and request /api/metrics", async () => {
  seen.length = 0;
  const r = await run(["report", base(a), base(b) + "/api/metrics", base(c)]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(seen.length, 3);
  for (const s of seen) {
    assert.equal(s.qa, "1");
    assert.equal(s.url, "/api/metrics");
  }
});

test("external and qa_excluded traffic are reported separately", async () => {
  const nested = normalizeMetrics({ traffic: { external: { requests: 120 }, qa: { requests: 30 } } });
  assert.equal(nested.external, 120);
  assert.equal(nested.qa_excluded, 30);
  const flat = normalizeMetrics({ external_requests: 80, qa_requests: 20, total_requests: 100 });
  assert.equal(flat.external, 80);
  assert.equal(flat.qa_excluded, 20);
  const oracle = normalizeMetrics({ total_requests: 190, qa_requests_excluded: 72, qa_excluded: true });
  assert.equal(oracle.external, 190);
  assert.equal(oracle.qa_excluded, 72);
  const incl = normalizeMetrics({ total_requests: 100, qa_requests: 25 });
  assert.equal(incl.external, 75);
  const r = await run(["report", base(a)]);
  assert.match(r.stdout, /external 200\s+qa_excluded 15/);
});

test("revenue ledger keeps every currency on its own separate row in every format", async () => {
  for (const fmt of ["table", "markdown", "json"]) {
    const r = await run(["report", base(b), "--format", fmt]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(mixedCurrencyLines(r.stdout), [], fmt + " output mixes currencies");
    for (const cur of Object.keys(CUR_RX)) assert.match(r.stdout, new RegExp("\\b" + cur + "\\b"), fmt + " missing " + cur);
  }
  const rep = JSON.parse((await run(["report", base(b), "--format", "json"])).stdout);
  const rev = Object.fromEntries(rep.services[0].revenue.map((x) => [x.currency, x]));
  assert.equal(rev.USD.amount, "49.00");
  assert.equal(rev.USD.settlements, 2);
  assert.equal(rev.XNO.amount, "0.250000");
  assert.equal(rev.sats.amount, "4200");
  assert.deepEqual(rep.services[0].revenue.map((x) => x.currency), Object.keys(CUR_RX));
});

test("USDC atomic math is exact to 6 decimals with BigInt", async () => {
  assert.equal(fromUnits(1234567n, 6), "1.234567");
  assert.equal(fromUnits(1n, 6), "0.000001");
  assert.equal(fromUnits(0n, 6), "0.000000");
  assert.equal(toUnits("9007199254740993.000001", 6), 9007199254740993000001n);
  const big = normalizeMetrics({ revenue: { USDC: { atomic: "9007199254740993" } } });
  assert.equal(big.revenue.find((x) => x.currency === "USDC").amount, "9007199254.740993");
  const dec = normalizeMetrics({ revenue: [{ currency: "USDC", amount: "0.1" }, { currency: "USDC", amount: "0.2" }] });
  assert.equal(dec.revenue.find((x) => x.currency === "USDC").atomic, "300000");
  const cents = normalizeMetrics({ revenue: { usd_cents: 4999 } });
  assert.equal(cents.revenue.find((x) => x.currency === "USD").amount, "49.99");
  const rep = JSON.parse((await run(["report", base(b), "--format", "json"])).stdout);
  const usdc = rep.services[0].revenue.find((x) => x.currency === "USDC");
  assert.equal(usdc.amount, "1.234567");
  assert.equal(usdc.atomic, "1234567");
  assert.equal(usdc.settlements, 7);
});

test("multi-endpoint aggregation sums funnels, recomputes conversion, and sums revenue per currency", async () => {
  const r = await run(["report", base(a), base(b), base(c), "--format", "json"]);
  assert.equal(r.code, 0, r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.services.length, 3);
  const ag = rep.aggregate;
  assert.equal(ag.ok_sources, 3);
  assert.equal(ag.external, 200 + 1000 + 300);
  assert.equal(ag.qa_excluded, 15);
  assert.deepEqual(counts(ag.funnel), { discovery: 550, initialize: 290, tools_list: 310, tools_call: 82, paid_402_challenges: 56, settled_payments: 10 });
  assert.equal(conv(ag.funnel).initialize, pctRound(290, 550));
  const usdc = ag.revenue.find((x) => x.currency === "USDC");
  assert.equal(usdc.atomic, String(1234567 + 2500000));
  assert.equal(usdc.amount, "3.734567");
  assert.equal(ag.revenue.find((x) => x.currency === "USD").amount, "49.00");
  const t = await run(["report", base(a), base(b), base(c)]);
  assert.match(t.stdout, /AGGREGATE/);
  assert.match(t.stdout, /Aggregate funnel/);
  assert.deepEqual(mixedCurrencyLines(t.stdout), []);
  const md = await run(["report", base(a), base(b), "--format", "markdown"]);
  assert.match(md.stdout, /## Aggregate/);
  assert.deepEqual(mixedCurrencyLines(md.stdout), []);
});

function pctRound(p, w) {
  return Math.round((p / w) * 1000) / 10;
}

test("--min-external threshold: exit 0 when met, exit 1 when below", async () => {
  const ok = await run(["report", base(a), "--min-external", "200"]);
  assert.equal(ok.code, 0, ok.stderr);
  const low = await run(["report", base(a), "--min-external", "201", "--format", "json"]);
  assert.equal(low.code, 1);
  const rep = JSON.parse(low.stdout);
  assert.equal(rep.aggregate.below_min_external, true);
  assert.equal(rep.exit_code, 1);
  const multi = await run(["report", base(a), base(b), "--min-external", "1200"]);
  assert.equal(multi.code, 0);
});

test("offline JSON snapshot file, including file:// URL", async () => {
  const f = path.join(dir, "snapshot.json");
  await writeFile(f, JSON.stringify(ANALYTICS_LIKE));
  const r = await run(["report", f, "--format", "json"]);
  assert.equal(r.code, 0, r.stderr);
  const s = JSON.parse(r.stdout).services[0];
  assert.equal(s.kind, "file");
  assert.equal(counts(s.funnel).tools_call, 50);
  const fu = await run(["report", "file://" + f, "--format", "json"]);
  assert.equal(fu.code, 0, fu.stderr);
  const mixed = await run(["report", f, base(a), "--format", "json"]);
  assert.equal(mixed.code, 0);
  assert.equal(JSON.parse(mixed.stdout).aggregate.ok_sources, 2);
});

test("partial and unstructured metrics stay resilient", async () => {
  for (const body of [{}, { hello: "world" }, { metrics: { total_requests: 5 } }, { routes: { "/": { count: 3, statuses: { 200: 3 } } } }, { by_status: { 200: 4, 402: 9 }, paid_x402: 2 }]) {
    const m = normalizeMetrics(body);
    assert.equal(m.funnel.length, 6);
    assert.equal(m.revenue.length, 4);
  }
  assert.equal(normalizeMetrics({ by_status: { 402: 9 }, paid_x402: 2 }).funnel.find((x) => x.stage === "paid_402_challenges").count, 9);
  assert.equal(normalizeMetrics({ by_status: { 402: 9 }, paid_x402: 2 }).funnel.find((x) => x.stage === "settled_payments").count, 2);
  assert.throws(() => normalizeMetrics([1, 2]));
  const rep = await buildReport([base(a)]);
  assert.equal(rep.ok, true);
});

test("table, markdown, and json output formats", async () => {
  const t = await run(["report", base(b)]);
  assert.equal(t.code, 0);
  assert.match(t.stdout, /stage\s+count\s+step conv/);
  assert.match(t.stdout, /tools_call\s+50\s+25\.0%/);
  assert.match(t.stdout, /Result: OK/);
  const m = await run(["report", base(b), "--format", "markdown"]);
  assert.equal(m.code, 0);
  assert.match(m.stdout, /^# mcp-traffic-funnel report/);
  assert.match(m.stdout, /\| tools_call \| 50 \| 25\.0% \|/);
  const j = await run(["report", base(b), "--json"]);
  assert.equal(j.code, 0);
  const rep = JSON.parse(j.stdout);
  assert.equal(rep.tool, "mcp-traffic-funnel");
  assert.equal(rep.exit_code, 0);
  const bad = await run(["report", base(b), "--format", "xml"]);
  assert.equal(bad.code, 2);
});

test("--help and --version", async () => {
  const h = await run(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /mcp-traffic-funnel report <url-or-file\.\.\.>/);
  assert.match(h.stdout, /Exit codes:/);
  const v = await run(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
});

test("unreachable endpoint, endpoint errors, and bad args exit codes", async () => {
  const dead = await run(["report", deadUrl, "--timeout", "3000"]);
  assert.equal(dead.code, 2);
  assert.match(dead.stdout, /unreachable/);
  const missing = await run(["report", path.join(dir, "nope.json")]);
  assert.equal(missing.code, 2);
  const e500 = await run(["report", base(err500)]);
  assert.equal(e500.code, 1);
  const bj = await run(["report", base(badJson)]);
  assert.equal(bj.code, 1);
  assert.equal((await run([])).code, 2);
  assert.equal((await run(["report"])).code, 2);
  assert.equal((await run(["report", base(a), "--bogus"])).code, 2);
  assert.equal((await run(["frobnicate", base(a)])).code, 2);
  assert.equal((await run(["report", base(a), "--min-external", "-1"])).code, 2);
  assert.equal((await run(["report", "ftp://example.com"])).code, 2);
});
