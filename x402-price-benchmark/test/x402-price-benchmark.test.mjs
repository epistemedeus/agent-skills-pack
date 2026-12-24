import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { keccak256, toChecksumAddress, percentileOf, computeCatalogBenchmarks, BUILTIN_BENCHMARKS } from "../lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "cli.mjs");
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const TREASURY = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";

function runCli(args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: opts.cwd || HERE, env: { ...process.env } });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const seen = [];
let server, base, catalogServer, catalogBase, tmp;

function v2Header(amount, payTo = TREASURY, extra = {}) {
  const doc = {
    x402Version: 2,
    error: "Payment Required",
    resource: { url: "https://api.example.com/paid", description: "Paid report", mimeType: "application/json" },
    accepts: [{ scheme: "exact", network: "eip155:8453", amount, asset: USDC, payTo, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" }, ...extra }],
    extensions: { bazaar: { info: { input: { type: "http", method: "GET" }, output: { type: "json" } }, schema: { type: "object" } } },
  };
  return Buffer.from(JSON.stringify(doc)).toString("base64");
}

function v1Body(amount, payTo = TREASURY, extra = {}) {
  return {
    x402Version: 1,
    error: "Payment Required",
    accepts: [{
      scheme: "exact", network: "base", maxAmountRequired: amount, asset: USDC, payTo,
      resource: "https://api.example.com/paid", description: "Paid report", mimeType: "application/json", maxTimeoutSeconds: 60,
      outputSchema: { input: { type: "http", method: "GET" } }, ...extra,
    }],
  };
}

const CATALOG = {
  items: [1000, 2000, 3000, 4000, 5000].map((a, i) => ({
    resource: "https://api.example.com/item" + i,
    accepts: [{ scheme: "exact", network: "base", maxAmountRequired: String(a), asset: USDC, payTo: TREASURY }],
  })),
};

before(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "x402-price-benchmark-"));
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      seen.push({ url: req.url, method: req.method, headers: { ...req.headers }, body });
      const send = (status, headers, obj) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(obj)); };
      switch (req.url.split("?")[0]) {
        case "/v2": return send(402, { "payment-required": v2Header("50000") }, { error: "Payment Required" });
        case "/v1": return send(402, {}, v1Body("20000"));
        case "/post": return send(402, {}, v1Body("30000"));
        case "/outlier": return send(402, { "payment-required": v2Header("400000") }, {});
        case "/placeholder-zero": return send(402, {}, v1Body("20000", "0x0000000000000000000000000000000000000000"));
        case "/placeholder-742d": return send(402, { "payment-required": v2Header("20000", "0x742d35Cc6634C0532925a3b844Bc454e4438f44e") }, {});
        case "/ok200": return send(200, {}, { ok: true });
        case "/wrong-asset": return send(402, {}, v1Body("20000", TREASURY, { asset: "0x1111111111111111111111111111111111111111" }));
        default: return send(404, {}, { error: "not found" });
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port;
  catalogServer = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(CATALOG));
  });
  await new Promise((r) => catalogServer.listen(0, "127.0.0.1", r));
  catalogBase = "http://127.0.0.1:" + catalogServer.address().port;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => catalogServer.close(r));
  await rm(tmp, { recursive: true, force: true });
});

test("library: keccak256 and EIP-55 checksum match known vectors", () => {
  assert.equal(Buffer.from(keccak256(Buffer.from(""))).toString("hex"), "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
  assert.equal(toChecksumAddress(TREASURY.toLowerCase()), TREASURY);
  assert.equal(toChecksumAddress(USDC.toLowerCase()), USDC);
});

test("library: built-in December 2026 Bazaar tables hold the specified atomic values", () => {
  const s = (t) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v.toString()]));
  assert.deepEqual(s(BUILTIN_BENCHMARKS.all), { p10: "1000", p25: "5000", p50: "10000", p75: "50000", p90: "100000", p95: "250000" });
  assert.deepEqual(s(BUILTIN_BENCHMARKS.audit), { p10: "10000", p25: "25000", p50: "50000", p75: "100000", p90: "250000", p95: "500000" });
  assert.deepEqual(s(BUILTIN_BENCHMARKS.data), { p10: "1000", p25: "2500", p50: "10000", p75: "25000", p90: "50000", p95: "100000" });
  assert.deepEqual(s(BUILTIN_BENCHMARKS.inference), { p10: "5000", p25: "10000", p50: "25000", p75: "75000", p90: "200000", p95: "500000" });
  assert.deepEqual(s(BUILTIN_BENCHMARKS.compute), { p10: "10000", p25: "50000", p50: "100000", p75: "250000", p90: "500000", p95: "1000000" });
});

test("live HTTP 402 v2 PAYMENT-REQUIRED base64 header benchmark exits 0", async () => {
  const r = await runCli(["bench", "--url", base + "/v2", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, "PASS");
  assert.equal(j.quote.atomic, "50000");
  assert.equal(j.quote.usdc, "0.05");
  assert.equal(j.quote.decodedFrom, "v2 PAYMENT-REQUIRED header");
  assert.equal(j.quote.network, "eip155:8453");
  assert.equal(j.quote.payTo, TREASURY);
  assert.equal(j.quote.payToIsTreasury, true);
  assert.equal(j.tier, "COMPETITIVE");
  assert.equal(j.percentileRank, 75);
});

test("live HTTP 402 v1 JSON accepts[] body benchmark exits 0", async () => {
  const r = await runCli(["bench", "--url", base + "/v1", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.quote.atomic, "20000");
  assert.equal(j.quote.usdc, "0.02");
  assert.equal(j.quote.network, "base");
  assert.match(j.quote.decodedFrom, /JSON body/);
  assert.equal(j.tier, "COMPETITIVE");
});

test("POST probe reads the v1 body", async () => {
  const r = await runCli(["bench", "--url", base + "/post", "--method", "POST", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).quote.atomic, "30000");
  assert.equal(seen.at(-1).method, "POST");
});

test("--atomic direct benchmark classifies all four tiers", async () => {
  const cases = [["1000", "BUDGET", 0], ["5000", "BUDGET", 0], ["30000", "COMPETITIVE", 0], ["50000", "COMPETITIVE", 0], ["80000", "PREMIUM", 0], ["100000", "PREMIUM", 0], ["100001", "OUTLIER", 1], ["500000", "OUTLIER", 1]];
  for (const [atomic, tier, code] of cases) {
    const r = await runCli(["bench", "--atomic", atomic, "--json"]);
    const j = JSON.parse(r.stdout);
    assert.equal(j.tier, tier, atomic);
    assert.equal(r.code, code, atomic + " " + r.stdout);
    assert.ok(j.percentileRank >= 0 && j.percentileRank <= 100);
  }
  const zero = JSON.parse((await runCli(["bench", "--atomic", "0", "--json"])).stdout);
  assert.equal(zero.percentileRank, 0);
  assert.equal(zero.tier, "BUDGET");
});

test("category selection changes the benchmark table", async () => {
  const expect = { audit: ["25000", "BUDGET"], data: ["2500", "COMPETITIVE"], inference: ["10000", "COMPETITIVE"], compute: ["50000", "BUDGET"], all: ["5000", "COMPETITIVE"] };
  for (const [cat, [p25, tier]] of Object.entries(expect)) {
    const j = JSON.parse((await runCli(["bench", "--atomic", "20000", "--category", cat, "--json"])).stdout);
    assert.equal(j.category, cat);
    assert.equal(j.benchmark.percentiles.p25.atomic, p25, cat);
    assert.equal(j.tier, tier, cat);
  }
  const compute = JSON.parse((await runCli(["bench", "--atomic", "600000", "--category", "compute", "--json"])).stdout);
  assert.equal(compute.tier, "OUTLIER");
  const all = await runCli(["bench", "--atomic", "600000", "--json"]);
  assert.equal(all.code, 1);
});

test("--catalog file computes exact live percentiles from a custom sample", async () => {
  const file = path.join(tmp, "catalog.json");
  await writeFile(file, JSON.stringify(CATALOG));
  const r = await runCli(["bench", "--atomic", "3500", "--catalog", file, "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.benchmark.source, "catalog:" + file);
  assert.equal(j.benchmark.sampleSize, 5);
  const p = j.benchmark.percentiles;
  assert.deepEqual([p.p10.atomic, p.p25.atomic, p.p50.atomic, p.p75.atomic, p.p90.atomic, p.p95.atomic], ["1400", "2000", "3000", "4000", "4600", "4800"]);
  assert.equal(j.tier, "COMPETITIVE");
  assert.equal(percentileOf([1000n, 2000n, 3000n, 4000n, 5000n], 90), 4600n);
  assert.equal(computeCatalogBenchmarks([1000, 2000, 3000, 4000, 5000]).table.p95, 4800n);
});

test("--catalog URL computes live percentiles over HTTP", async () => {
  const r = await runCli(["bench", "--url", base + "/v1", "--catalog", catalogBase + "/catalog", "--json"]);
  const j = JSON.parse(r.stdout);
  assert.equal(j.benchmark.percentiles.p90.atomic, "4600");
  assert.equal(j.tier, "OUTLIER");
  assert.equal(r.code, 1);
});

test("--max-percentile threshold exits 1 when exceeded and 0 when met", async () => {
  const over = await runCli(["bench", "--atomic", "50000", "--max-percentile", "50", "--json"]);
  assert.equal(over.code, 1);
  assert.ok(JSON.parse(over.stdout).findings.some((f) => f.code === "PB-MAX-PERCENTILE"));
  const met = await runCli(["bench", "--atomic", "50000", "--max-percentile", "75", "--json"]);
  assert.equal(met.code, 0);
});

test("--max-usdc threshold exits 1 when exceeded and 0 when met", async () => {
  const over = await runCli(["bench", "--url", base + "/v2", "--max-usdc", "0.02", "--json"]);
  assert.equal(over.code, 1);
  const j = JSON.parse(over.stdout);
  assert.ok(j.findings.some((f) => f.code === "PB-MAX-USDC"));
  assert.equal(j.caps.maxUsdcAtomic, "20000");
  const met = await runCli(["bench", "--url", base + "/v2", "--max-usdc", "0.05", "--json"]);
  assert.equal(met.code, 0);
});

test("placeholder payTo addresses are rejected with exit 1", async () => {
  for (const p of ["/placeholder-zero", "/placeholder-742d"]) {
    const r = await runCli(["bench", "--url", base + p, "--json"]);
    assert.equal(r.code, 1, p + " " + r.stdout);
    const j = JSON.parse(r.stdout);
    assert.equal(j.verdict, "FAIL");
    assert.ok(j.findings.some((f) => f.code === "PB-PAYTO" && /placeholder/.test(f.message)), p);
  }
});

test("non-402 status exits 1", async () => {
  const r = await runCli(["bench", "--url", base + "/ok200", "--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.ok(j.findings.some((f) => f.code === "PB-402-STATUS"));
  assert.equal(j.quote.httpStatus, 200);
});

test("402 without a Base USDC offer exits 1", async () => {
  const r = await runCli(["bench", "--url", base + "/wrong-asset", "--json"]);
  assert.equal(r.code, 1);
  assert.ok(JSON.parse(r.stdout).findings.some((f) => f.code === "PB-402-QUOTE"));
});

test("probes send X-Pilot-QA: 1 and no payment headers", async () => {
  seen.length = 0;
  await runCli(["bench", "--url", base + "/v2"]);
  await runCli(["bench", "--url", base + "/post", "--method", "POST"]);
  assert.equal(seen.length, 2);
  for (const s of seen) {
    assert.equal(s.headers["x-pilot-qa"], "1");
    for (const h of Object.keys(s.headers)) assert.doesNotMatch(h, /payment|authorization/i, h);
  }
});

test("offline --fixture benchmarks saved v2 and v1 responses", async () => {
  const v2 = path.join(tmp, "v2.json");
  await writeFile(v2, JSON.stringify({ status: 402, url: "https://api.example.com/paid", headers: { "PAYMENT-REQUIRED": v2Header("8000") }, body: {} }));
  const a = await runCli(["bench", "--fixture", v2, "--json"]);
  assert.equal(a.code, 0, a.stdout + a.stderr);
  assert.equal(JSON.parse(a.stdout).quote.atomic, "8000");
  const v1 = path.join(tmp, "v1.json");
  await writeFile(v1, JSON.stringify(v1Body("150000")));
  const b = await runCli(["bench", "--fixture", v1]);
  assert.equal(b.code, 1);
  assert.match(b.stdout, /OUTLIER/);
  const ex = await runCli(["bench", "--fixture", path.join(HERE, "..", "examples", "v2-402.json"), "--json"]);
  assert.equal(ex.code, 0, ex.stdout + ex.stderr);
});

test("--json, --help, and --version work", async () => {
  const j = await runCli(["bench", "--atomic", "10000", "--json"]);
  const parsed = JSON.parse(j.stdout);
  assert.equal(parsed.tool, "x402-price-benchmark");
  assert.equal(parsed.readOnly, true);
  assert.equal(parsed.paymentHeadersSent, false);
  const help = await runCli(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--max-percentile/);
  const v = await runCli(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
  const text = await runCli(["bench", "--atomic", "10000"]);
  assert.match(text.stdout, /tier: COMPETITIVE/);
});

test("usage errors exit 2", async () => {
  const bad = [
    ["bench"],
    ["bench", "--atomic", "1000", "--url", base + "/v2"],
    ["bench", "--atomic", "abc"],
    ["bench", "--atomic", "1.5"],
    ["bench", "--atomic", "1000", "--category", "music"],
    ["bench", "--atomic", "1000", "--max-percentile", "150"],
    ["bench", "--atomic", "1000", "--max-usdc", "abc"],
    ["bench", "--url", base + "/v2", "--method", "DELETE"],
    ["bench", "--atomic", "1000", "--bogus"],
    ["frobnicate", "--atomic", "1"],
    ["bench", "--fixture", path.join(tmp, "missing.json")],
    ["bench", "--url", "http://example.com/paid"],
  ];
  for (const args of bad) {
    const r = await runCli(args);
    assert.equal(r.code, 2, args.join(" ") + " -> " + r.code + " " + r.stdout + r.stderr);
  }
  const j = await runCli(["bench", "--json"]);
  assert.equal(j.code, 2);
  assert.equal(JSON.parse(j.stdout).verdict, "ERROR");
});
