import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  toChecksumAddress, formatMultiple, classifyTier, atomicToUsdcFixed, medianAtomic, checkPayTo, withinMultiple, parseMultiple,
} from "../lib.mjs";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");
const TREASURY = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PLACEHOLDER_742D = "0x742d35Cc6634C0532925a3b844Bc454e4438f44e";
const ZERO = "0x0000000000000000000000000000000000000000";
const WRONG_ASSET = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

let tmp;
const servers = [];
const seen = [];

before(async () => { tmp = await mkdtemp(path.join(tmpdir(), "x402-scout-")); });
after(async () => {
  for (const s of servers) await new Promise((r) => s.close(r));
  await rm(tmp, { recursive: true, force: true });
});

function v1Offer(o = {}) {
  return {
    scheme: "exact", network: "base", maxAmountRequired: "1000", resource: "https://api.example.com/paid",
    description: "Paid report", mimeType: "application/json", payTo: TREASURY, maxTimeoutSeconds: 60, asset: USDC,
    extra: { name: "USD Coin", version: "2" }, ...o,
  };
}
function v2Offer(o = {}) {
  return {
    scheme: "exact", network: "eip155:8453", amount: "1000", payTo: TREASURY, maxTimeoutSeconds: 60, asset: USDC,
    extra: { name: "USD Coin", version: "2" }, ...o,
  };
}
function challenge({ v1 = {}, v2 = {}, status = 402, header = true, body = true, stripe = false, rawBody } = {}) {
  const v2doc = { x402Version: 2, error: "Payment Required", resource: { url: "https://api.example.com/paid" }, accepts: [v2Offer(v2)] };
  const headers = { "content-type": "application/json" };
  if (header) headers["payment-required"] = Buffer.from(JSON.stringify(v2doc)).toString("base64");
  const cap = { status, headers };
  if (body) cap.body = { x402Version: 1, error: "Payment Required", accepts: [v1Offer(v1)] };
  if (stripe && cap.body) cap.body.stripe_options = { buy_url: "https://samedaydesk.com/first-use-report", currency: "USD", label: "Pay by card" };
  if (rawBody !== undefined) cap.rawBody = rawBody;
  return cap;
}

async function mockServer(routes) {
  const s = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    const route = routes[req.url] ?? routes["*"];
    if (!route) { res.writeHead(404, { "content-type": "text/plain" }); res.end("not found"); return; }
    if (route.delayMs) { setTimeout(() => send(res, route), route.delayMs); return; }
    send(res, route);
  });
  servers.push(s);
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return "http://127.0.0.1:" + s.address().port;
}
function send(res, cap) {
  res.writeHead(cap.status, cap.headers);
  res.end(cap.rawBody !== undefined ? cap.rawBody : cap.body ? JSON.stringify(cap.body) : "");
}

function runCli(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => { stdout += d; });
    p.stderr.on("data", (d) => { stderr += d; });
    p.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
async function runJson(args) {
  const r = await runCli([...args, "--json"]);
  let report = null;
  try { report = JSON.parse(r.stdout); } catch { /* leave null */ }
  return { ...r, report };
}
const byPath = (report, p) => report.results.find((r) => new URL(r.url).pathname === p);

test("library math: checksum, fixed USDC, multiples, tiers, max-multiple, median", () => {
  assert.equal(toChecksumAddress(TREASURY.toLowerCase()), TREASURY);
  assert.equal(toChecksumAddress(USDC.toLowerCase()), USDC);
  assert.equal(atomicToUsdcFixed(1000n), "0.001000");
  assert.equal(atomicToUsdcFixed(20000n), "0.020000");
  assert.equal(atomicToUsdcFixed(1234567n), "1.234567");
  assert.equal(formatMultiple(1000n), "1.0");
  assert.equal(formatMultiple(10000n), "10.0");
  assert.equal(formatMultiple(20000n), "20.0");
  assert.equal(formatMultiple(1250n), "1.25");
  assert.equal(formatMultiple(2000n, 500n), "4.0");
  assert.equal(classifyTier(500n), "AT_FLOOR");
  assert.equal(classifyTier(1000n), "AT_FLOOR");
  assert.equal(classifyTier(1001n), "COMPETITIVE");
  assert.equal(classifyTier(10000n), "COMPETITIVE");
  assert.equal(classifyTier(10001n), "PREMIUM");
  assert.equal(classifyTier(50000n), "PREMIUM");
  assert.equal(classifyTier(50001n), "OVERPRICED");
  assert.equal(withinMultiple(2500n, 1000n, parseMultiple("2.5")), true);
  assert.equal(withinMultiple(2501n, 1000n, parseMultiple("2.5")), false);
  assert.equal(medianAtomic([1000n, 2000n, 3000n]), "2000");
  assert.equal(medianAtomic([1000n, 2000n]), "1500");
  assert.equal(medianAtomic([1000n, 2001n]), "1500.5");
  assert.equal(medianAtomic([]), null);
  assert.equal(checkPayTo(TREASURY).ok, true);
  assert.equal(checkPayTo(PLACEHOLDER_742D).ok, false);
  assert.equal(checkPayTo(ZERO).ok, false);
});

test("--help and --version exit 0", async () => {
  const h = await runCli(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /x402-bazaar-price-scout 1\.0\.0/);
  assert.match(h.stdout, /--floor-atomic/);
  assert.match(h.stdout, /--urls-file/);
  const v = await runCli(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
});

test("usage errors exit 2: no URL, bad flag, bad values, bad URL scheme", async () => {
  assert.equal((await runCli([])).code, 2);
  assert.equal((await runCli(["--bogus", "https://example.com"])).code, 2);
  assert.equal((await runCli(["https://example.com", "--sort", "name"])).code, 2);
  assert.equal((await runCli(["https://example.com", "--method", "DELETE"])).code, 2);
  assert.equal((await runCli(["https://example.com", "--floor-atomic", "0"])).code, 2);
  assert.equal((await runCli(["https://example.com", "--max-multiple", "-1"])).code, 2);
  assert.equal((await runCli(["https://example.com", "--timeout", "abc"])).code, 2);
  assert.equal((await runCli(["http://example.com/paid"])).code, 2);
  assert.equal((await runCli(["--urls-file", path.join(tmp, "missing.txt")])).code, 2);
  const j = await runJson([]);
  assert.equal(j.code, 2);
  assert.equal(j.report.exitCode, 2);
  assert.equal(j.report.verdict, "ERROR");
});

test("single URL: clean v1+v2 parity at 1000 atomic is AT_FLOOR 1.0x, exit 0, unpaid probe with X-Pilot-QA", async () => {
  const base = await mockServer({ "/paid": challenge({ stripe: true }) });
  seen.length = 0;
  const r = await runJson([base + "/paid"]);
  assert.equal(r.code, 0);
  const rep = r.report;
  assert.equal(rep.verdict, "CLEAN");
  assert.equal(rep.readOnly, true);
  assert.equal(rep.paymentHeadersSent, false);
  assert.equal(rep.floor.atomic, "1000");
  assert.equal(rep.floor.usdc, "0.001000");
  const x = rep.results[0];
  assert.equal(x.httpStatus, 402);
  assert.equal(x.quoted, true);
  assert.equal(x.ok, true);
  assert.equal(x.atomicAmount, "1000");
  assert.equal(x.usdcAmount, "0.001000");
  assert.equal(x.multiple, "1.0");
  assert.equal(x.tier, "AT_FLOOR");
  assert.equal(x.payTo, TREASURY);
  assert.equal(x.payToIsTreasury, true);
  assert.equal(x.asset.toLowerCase(), USDC.toLowerCase());
  assert.equal(x.parity.compared, true);
  assert.equal(x.parity.match, true);
  assert.equal(x.stripeFallback.buyUrl, "https://samedaydesk.com/first-use-report");
  assert.equal(x.stripeFallback.currency, "USD");
  assert.deepEqual(rep.fleet, { count: 1, quoted: 1, clean: 1, minAtomic: "1000", medianAtomic: "1000", maxAtomic: "1000", cheapestUrl: base + "/paid", tiers: { AT_FLOOR: 1, COMPETITIVE: 0, PREMIUM: 0, OVERPRICED: 0 } });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, "GET");
  assert.equal(seen[0].headers["x-pilot-qa"], "1");
  assert.equal(seen[0].headers["x-payment"], undefined);
  assert.equal(seen[0].headers["payment-signature"], undefined);
});

test("text output prints a comparison table, treasury payTo, and separate USD checkout line", async () => {
  const base = await mockServer({ "/paid": challenge({ v1: { maxAmountRequired: "20000" }, v2: { amount: "20000" }, stripe: true }) });
  const r = await runCli([base + "/paid"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /HTTP\s+ATOMIC\s+USDC\s+MULTIPLE\s+TIER\s+STATUS\s+URL/);
  assert.match(r.stdout, /20000\s+0\.020000\s+20\.0x\s+PREMIUM\s+CLEAN/);
  assert.match(r.stdout, /Base USDC treasury/);
  assert.match(r.stdout, /card checkout \(USD\): https:\/\/samedaydesk\.com\/first-use-report/);
  assert.match(r.stdout, /cheapest: /);
  for (const line of r.stdout.split("\n")) assert.ok(!(/\bUSD\b/.test(line) && /\bUSDC\b/.test(line)), "USD and USDC on one line: " + line);
});

test("fleet: parallel scouting, sort by price, multiple, url, and fleet summary", async () => {
  const base = await mockServer({
    "/c": challenge({ v1: { maxAmountRequired: "20000" }, v2: { amount: "20000" } }),
    "/a": challenge({ v1: { maxAmountRequired: "5000" }, v2: { amount: "5000" } }),
    "/b": challenge({ v1: { maxAmountRequired: "1000" }, v2: { amount: "1000" } }),
    "/d": challenge({ v1: { maxAmountRequired: "60000" }, v2: { amount: "60000" } }),
  });
  const urls = ["/c", "/a", "/b", "/d"].map((p) => base + p);
  const r = await runJson(urls);
  assert.equal(r.code, 0);
  assert.deepEqual(r.report.results.map((x) => new URL(x.url).pathname), ["/b", "/a", "/c", "/d"]);
  assert.deepEqual(r.report.results.map((x) => x.multiple + "x"), ["1.0x", "5.0x", "20.0x", "60.0x"]);
  assert.deepEqual(r.report.results.map((x) => x.tier), ["AT_FLOOR", "COMPETITIVE", "PREMIUM", "OVERPRICED"]);
  const f = r.report.fleet;
  assert.equal(f.count, 4);
  assert.equal(f.quoted, 4);
  assert.equal(f.minAtomic, "1000");
  assert.equal(f.medianAtomic, "12500");
  assert.equal(f.maxAtomic, "60000");
  assert.equal(f.cheapestUrl, base + "/b");
  assert.deepEqual(f.tiers, { AT_FLOOR: 1, COMPETITIVE: 1, PREMIUM: 1, OVERPRICED: 1 });

  const m = await runJson([...urls, "--sort", "multiple"]);
  assert.deepEqual(m.report.results.map((x) => new URL(x.url).pathname), ["/b", "/a", "/c", "/d"]);
  const u = await runJson([...urls, "--sort", "url"]);
  assert.deepEqual(u.report.results.map((x) => new URL(x.url).pathname), ["/a", "/b", "/c", "/d"]);
  assert.equal(u.report.sort, "url");
});

test("--urls-file reads line list with comments and JSON arrays, dedupes with positional URLs", async () => {
  const base = await mockServer({
    "/a": challenge(),
    "/b": challenge({ v1: { maxAmountRequired: "3000" }, v2: { amount: "3000" } }),
  });
  const lines = path.join(tmp, "urls.txt");
  await writeFile(lines, "# fleet\n" + base + "/a\n\n" + base + "/b\n");
  const r = await runJson(["--urls-file", lines]);
  assert.equal(r.code, 0);
  assert.equal(r.report.fleet.count, 2);
  const arr = path.join(tmp, "urls.json");
  await writeFile(arr, JSON.stringify([base + "/b"]));
  const r2 = await runJson([base + "/a", base + "/a", "--urls-file", arr]);
  assert.equal(r2.code, 0);
  assert.equal(r2.report.fleet.count, 2);
});

test("--max-multiple: breach exits 1, boundary equal passes, fractional multiple works", async () => {
  const base = await mockServer({
    "/a": challenge({ v1: { maxAmountRequired: "10000" }, v2: { amount: "10000" } }),
    "/b": challenge({ v1: { maxAmountRequired: "20000" }, v2: { amount: "20000" } }),
  });
  const ok = await runJson([base + "/a", base + "/b", "--max-multiple", "20"]);
  assert.equal(ok.code, 0);
  assert.equal(ok.report.maxMultiple, "20");
  const bad = await runJson([base + "/a", base + "/b", "--max-multiple", "10"]);
  assert.equal(bad.code, 1);
  assert.equal(bad.report.verdict, "FLAGGED");
  assert.equal(byPath(bad.report, "/a").ok, true);
  assert.equal(byPath(bad.report, "/b").ok, false);
  assert.equal(byPath(bad.report, "/b").overMaxMultiple, true);
  assert.match(byPath(bad.report, "/b").issues.join(" "), /above --max-multiple 10/);
  const frac = await runJson([base + "/a", "--max-multiple", "9.5"]);
  assert.equal(frac.code, 1);
});

test("--floor-atomic changes the multiple and tier", async () => {
  const base = await mockServer({ "/a": challenge({ v1: { maxAmountRequired: "20000" }, v2: { amount: "20000" } }) });
  const r = await runJson([base + "/a", "--floor-atomic", "20000"]);
  assert.equal(r.code, 0);
  assert.equal(r.report.floor.atomic, "20000");
  assert.equal(r.report.results[0].multiple, "1.0");
  assert.equal(r.report.results[0].tier, "AT_FLOOR");
  const r2 = await runJson([base + "/a", "--floor-atomic", "500"]);
  assert.equal(r2.report.results[0].multiple, "40.0");
  assert.equal(r2.report.results[0].tier, "PREMIUM");
});

test("v1/v2 parity mismatch on amount exits 1", async () => {
  const base = await mockServer({ "/a": challenge({ v1: { maxAmountRequired: "1000" }, v2: { amount: "5000" } }) });
  const r = await runJson([base + "/a"]);
  assert.equal(r.code, 1);
  const x = r.report.results[0];
  assert.equal(x.parity.compared, true);
  assert.equal(x.parity.match, false);
  assert.match(x.parity.mismatches.join(" "), /amount differs: v1 1000 vs v2 5000/);
});

test("v1/v2 parity mismatch on payTo exits 1", async () => {
  const base = await mockServer({ "/a": challenge({ v2: { payTo: "0x1111111111111111111111111111111111111112" } }) });
  const r = await runJson([base + "/a"]);
  assert.equal(r.code, 1);
  assert.match(r.report.results[0].parity.mismatches.join(" "), /payTo differs/);
});

test("placeholder payTo addresses 0x742d and 0x0000 are flagged, exit 1", async () => {
  const base = await mockServer({
    "/p": challenge({ v1: { payTo: PLACEHOLDER_742D }, v2: { payTo: PLACEHOLDER_742D } }),
    "/z": challenge({ v1: { payTo: ZERO }, v2: { payTo: ZERO } }),
  });
  const r = await runJson([base + "/p", base + "/z"]);
  assert.equal(r.code, 1);
  assert.match(byPath(r.report, "/p").issues.join(" "), /0x742d example placeholder/);
  assert.match(byPath(r.report, "/z").issues.join(" "), /zero address placeholder/);
  assert.equal(r.report.fleet.quoted, 2);
});

test("wrong USDC asset contract is flagged, exit 1", async () => {
  const base = await mockServer({ "/a": challenge({ v1: { asset: WRONG_ASSET }, v2: { asset: WRONG_ASSET } }) });
  const r = await runJson([base + "/a"]);
  assert.equal(r.code, 1);
  assert.match(r.report.results[0].issues.join(" "), /is not Base USDC/);
});

test("non-402 response and 402 without a quote exit 1 and sort after quoted endpoints", async () => {
  const base = await mockServer({
    "/ok200": { status: 200, headers: { "content-type": "application/json" }, body: { ok: true } },
    "/empty402": { status: 402, headers: { "content-type": "application/json" }, body: { error: "pay" } },
    "/paid": challenge({ v1: { maxAmountRequired: "7000" }, v2: { amount: "7000" } }),
  });
  const r = await runJson([base + "/ok200", base + "/empty402", base + "/paid"]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.report.results.map((x) => new URL(x.url).pathname), ["/paid", "/ok200", "/empty402"]);
  assert.match(byPath(r.report, "/ok200").issues.join(" "), /HTTP 200 instead of HTTP 402/);
  assert.match(byPath(r.report, "/empty402").issues.join(" "), /no x402 quote/);
  assert.equal(r.report.fleet.count, 3);
  assert.equal(r.report.fleet.quoted, 1);
  assert.equal(r.report.fleet.cheapestUrl, base + "/paid");
});

test("single-version quotes: v1 body only and v2 header only are quoted", async () => {
  const base = await mockServer({
    "/v1": challenge({ header: false, v1: { maxAmountRequired: "4000" } }),
    "/v2": challenge({ body: false, v2: { amount: "6000" } }),
  });
  const r = await runJson([base + "/v1", base + "/v2"]);
  assert.equal(r.code, 0);
  assert.equal(byPath(r.report, "/v1").atomicAmount, "4000");
  assert.equal(byPath(r.report, "/v1").parity.compared, false);
  assert.equal(byPath(r.report, "/v2").atomicAmount, "6000");
  const t = await runCli([base + "/v1", base + "/v2"]);
  assert.match(t.stdout, /parity: v1 body only/);
  assert.match(t.stdout, /parity: v2 header only/);
});

test("--method POST sends an unpaid JSON POST", async () => {
  const base = await mockServer({ "/paid": challenge() });
  seen.length = 0;
  const r = await runJson([base + "/paid", "--method", "POST"]);
  assert.equal(r.code, 0);
  assert.equal(r.report.method, "POST");
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].headers["x-pilot-qa"], "1");
});

test("unreachable endpoint and --timeout are reported as flagged, exit 1", async () => {
  const closed = http.createServer();
  await new Promise((r) => closed.listen(0, "127.0.0.1", r));
  const port = closed.address().port;
  await new Promise((r) => closed.close(r));
  const r = await runJson(["http://127.0.0.1:" + port + "/paid"]);
  assert.equal(r.code, 1);
  assert.equal(r.report.results[0].httpStatus, 0);
  assert.match(r.report.results[0].issues.join(" "), /request failed/);

  const slow = await mockServer({ "/slow": { ...challenge(), delayMs: 600 } });
  const t = await runJson([slow + "/slow", "--timeout", "100"]);
  assert.equal(t.code, 1);
  assert.match(t.report.results[0].issues.join(" "), /timeout after 100 ms/);
});

test("live-style header carrying x402Version 1 with stripe_options in the header decodes and matches body", async () => {
  const doc = {
    x402Version: 1, error: "Payment Required",
    accepts: [{ scheme: "exact", network: "eip155:8453", maxAmountRequired: "20000", payTo: TREASURY, asset: USDC }],
    stripe_options: { buy_url: "https://samedaydesk.com/first-use-report", currency: "USD" },
  };
  const base = await mockServer({
    "/paid": {
      status: 402,
      headers: { "content-type": "application/json", "payment-required": Buffer.from(JSON.stringify(doc)).toString("base64") },
      body: { ...doc },
    },
  });
  const r = await runJson([base + "/paid"]);
  assert.equal(r.code, 0);
  const x = r.report.results[0];
  assert.equal(x.atomicAmount, "20000");
  assert.equal(x.multiple, "20.0");
  assert.equal(x.tier, "PREMIUM");
  assert.equal(x.parity.match, true);
  assert.equal(x.stripeFallback.buyUrl, "https://samedaydesk.com/first-use-report");
});
