import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { toChecksumAddress, formatMultiple, classifyMultiple } from "../lib.mjs";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");
const TREASURY = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const OTHER = "0x1111111111111111111111111111111111111112";

let tmp;
const servers = [];
const seen = [];

before(async () => { tmp = await mkdtemp(path.join(tmpdir(), "x402-buyer-")); });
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
function capture({ v1 = {}, v2 = {}, status = 402, facilitator, header = true, body = true } = {}) {
  const v2doc = { x402Version: 2, error: "Payment Required", resource: { url: "https://api.example.com/paid" }, accepts: [v2Offer(v2)] };
  if (facilitator) v2doc.accepts[0].facilitator = facilitator;
  const headers = { "content-type": "application/json" };
  if (header) headers["payment-required"] = Buffer.from(JSON.stringify(v2doc)).toString("base64");
  const cap = { status, url: "https://api.example.com/paid", headers };
  if (body) cap.body = { x402Version: 1, error: "Payment Required", accepts: [v1Offer(v1)] };
  return cap;
}

let fxCount = 0;
async function fixture(cap) {
  const f = path.join(tmp, "fx-" + (++fxCount) + ".json");
  await writeFile(f, JSON.stringify(cap, null, 2));
  return f;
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
  return { ...r, report: JSON.parse(r.stdout) };
}
const rule = (report, id) => report.checks.find((c) => c.id === id);

async function mockServer(handler) {
  const s = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    handler(req, res);
  });
  servers.push(s);
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return "http://127.0.0.1:" + s.address().port;
}
function send402(res, cap) {
  res.writeHead(cap.status, cap.headers);
  res.end(cap.body ? JSON.stringify(cap.body) : "");
}

test("EIP-55 checksum helper matches known addresses", () => {
  assert.equal(toChecksumAddress(TREASURY.toLowerCase()), TREASURY);
  assert.equal(toChecksumAddress(USDC.toLowerCase()), USDC);
});

test("clean v1+v2 parity at 1000 atomic (1.0x) is SAFE_TO_PAY exit 0", async () => {
  const f = await fixture(capture());
  const r = await runJson(["check", "--fixture", f]);
  assert.equal(r.code, 0);
  assert.equal(r.report.verdict, "SAFE_TO_PAY");
  assert.equal(r.report.exitCode, 0);
  assert.equal(r.report.quote.atomic, "1000");
  assert.equal(r.report.quote.usdc, "0.001");
  assert.equal(r.report.quote.payToIsTreasury, true);
  assert.equal(r.report.benchmark.multiple, "1.0");
  assert.equal(r.report.benchmark.classification, "AT_BENCHMARK");
  assert.equal(r.report.parity.compared, true);
  assert.deepEqual(r.report.failedRules, []);
  for (const c of r.report.checks) assert.equal(c.status, "PASS", c.id + ": " + c.detail);
  const t = await runCli(["check", "--fixture", f]);
  assert.equal(t.code, 0);
  assert.match(t.stdout, /SAFE_TO_PAY/);
});

test("live local server: unpaid probe sends X-Pilot-QA: 1 and zero payment headers", async () => {
  const cap = capture({ facilitator: "https://facilitator.payai.network" });
  const base = await mockServer((req, res) => send402(res, cap));
  const before = seen.length;
  const r = await runJson(["check", "--url", base + "/paid", "--method", "POST"]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.report.verdict, "SAFE_TO_PAY");
  assert.equal(rule(r.report, "BUY-FACILITATOR").status, "PASS");
  const reqs = seen.slice(before);
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].method, "POST");
  assert.equal(reqs[0].headers["x-pilot-qa"], "1");
  for (const h of ["x-payment", "payment-signature", "payment", "authorization"]) assert.equal(reqs[0].headers[h], undefined, h);
  assert.equal(r.report.paymentHeadersSent, false);
  assert.equal(r.report.readOnly, true);
});

test("v1 vs v2 price mismatch is DO_NOT_PAY exit 1 (BUY-PARITY)", async () => {
  const f = await fixture(capture({ v2: { amount: "50000" } }));
  const r = await runJson(["check", "--fixture", f]);
  assert.equal(r.code, 1);
  assert.equal(r.report.verdict, "DO_NOT_PAY");
  assert.ok(r.report.failedRules.includes("BUY-PARITY"));
  assert.match(rule(r.report, "BUY-PARITY").detail, /amount differs: v1 1000 vs v2 50000/);
});

test("v1 vs v2 payTo mismatch is exit 1 (BUY-PARITY)", async () => {
  const other = toChecksumAddress("0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc");
  const f = await fixture(capture({ v2: { payTo: other } }));
  const r = await runJson(["check", "--fixture", f]);
  assert.equal(r.code, 1);
  assert.ok(r.report.failedRules.includes("BUY-PARITY"));
  assert.match(rule(r.report, "BUY-PARITY").detail, /payTo differs/);
});

test("placeholder payTo 0x0000... and 0x742d... rejected exit 1 (BUY-PAYTO)", async () => {
  for (const bad of ["0x0000000000000000000000000000000000000000", "0x000000000000000000000000000000000000dEaD", "0x742d35Cc6634C0532925a3b844Bc454e4438f44e", "0x1234"]) {
    const f = await fixture(capture({ v1: { payTo: bad }, v2: { payTo: bad } }));
    const r = await runJson(["check", "--fixture", f]);
    assert.equal(r.code, 1, bad);
    assert.ok(r.report.failedRules.includes("BUY-PAYTO"), bad + " " + JSON.stringify(r.report.failedRules));
  }
});

test("bad EIP-55 checksum on payTo is exit 1 (BUY-PAYTO)", async () => {
  const bad = "0x8904df3DE6DFEe6a7C8cc38619d2f17806213Cee";
  const f = await fixture(capture({ v1: { payTo: bad }, v2: { payTo: bad } }));
  const r = await runJson(["check", "--fixture", f]);
  assert.equal(r.code, 1);
  assert.match(rule(r.report, "BUY-PAYTO").detail, /EIP-55/);
});

test("--allow-payto enforcement: matching passes, different payee exits 1", async () => {
  const f = await fixture(capture());
  const ok = await runJson(["check", "--fixture", f, "--allow-payto", TREASURY.toLowerCase()]);
  assert.equal(ok.code, 0);
  const bad = await runJson(["check", "--fixture", f, "--allow-payto", OTHER]);
  assert.equal(bad.code, 1);
  assert.ok(bad.report.failedRules.includes("BUY-PAYTO"));
  assert.match(rule(bad.report, "BUY-PAYTO").detail, /--allow-payto/);
});

test("wrong asset or wrong network exits 1 (BUY-ASSET)", async () => {
  const a = await fixture(capture({ v1: { asset: "0x1111111111111111111111111111111111111111" }, v2: { asset: "0x1111111111111111111111111111111111111111" } }));
  const ra = await runJson(["check", "--fixture", a]);
  assert.equal(ra.code, 1);
  assert.ok(ra.report.failedRules.includes("BUY-ASSET"));
  const n = await fixture(capture({ v1: { network: "base-sepolia" }, v2: { network: "base-sepolia" } }));
  const rn = await runJson(["check", "--fixture", n]);
  assert.equal(rn.code, 1);
  assert.ok(rn.report.failedRules.includes("BUY-ASSET"));
  assert.equal(rule(rn.report, "BUY-PARITY").status, "PASS");
});

test("untrusted or non-HTTPS facilitator exits 1 (BUY-FACILITATOR)", async () => {
  const u = await fixture(capture({ facilitator: "https://evil-facilitator.example" }));
  const ru = await runJson(["check", "--fixture", u]);
  assert.equal(ru.code, 1);
  assert.ok(ru.report.failedRules.includes("BUY-FACILITATOR"));
  const allowed = await runJson(["check", "--fixture", u, "--allow-facilitator", "https://evil-facilitator.example"]);
  assert.equal(allowed.code, 0, allowed.stdout);
  const h = await fixture(capture({ facilitator: "http://facilitator.payai.network" }));
  const rh = await runJson(["check", "--fixture", h]);
  assert.equal(rh.code, 1);
  assert.match(rule(rh.report, "BUY-FACILITATOR").detail, /HTTPS/);
  const cdp = await fixture(capture({ facilitator: "https://api.cdp.coinbase.com/platform/v2/x402" }));
  assert.equal((await runCli(["check", "--fixture", cdp])).code, 0);
});

test("benchmark multiple math: 1000 = 1.0x, 10000 = 10.0x, 50000 = 50.0x and classification", async () => {
  assert.equal(formatMultiple(1000n), "1.0");
  assert.equal(formatMultiple(10000n), "10.0");
  assert.equal(formatMultiple(50000n), "50.0");
  assert.equal(formatMultiple(2500n), "2.5");
  assert.equal(formatMultiple(500n), "0.5");
  assert.equal(classifyMultiple(1000n), "AT_BENCHMARK");
  assert.equal(classifyMultiple(10000n), "MODERATE");
  assert.equal(classifyMultiple(50000n), "PREMIUM");
  assert.equal(classifyMultiple(50001n), "HIGH_MULTIPLE");
  for (const [amt, mult, cls] of [["10000", "10.0", "MODERATE"], ["50000", "50.0", "PREMIUM"], ["60000", "60.0", "HIGH_MULTIPLE"]]) {
    const f = await fixture(capture({ v1: { maxAmountRequired: amt }, v2: { amount: amt } }));
    const r = await runJson(["check", "--fixture", f]);
    assert.equal(r.code, 0, amt);
    assert.equal(r.report.benchmark.multiple, mult);
    assert.equal(r.report.benchmark.classification, cls);
  }
});

test("--max-benchmark-multiple over cap exits 1, exact BigInt boundary passes", async () => {
  const f = await fixture(capture({ v1: { maxAmountRequired: "50000" }, v2: { amount: "50000" } }));
  const over = await runJson(["check", "--fixture", f, "--max-benchmark-multiple", "10"]);
  assert.equal(over.code, 1);
  assert.ok(over.report.failedRules.includes("BUY-BENCHMARK"));
  assert.equal((await runCli(["check", "--fixture", f, "--max-benchmark-multiple", "50"])).code, 0);
  assert.equal((await runCli(["check", "--fixture", f, "--max-benchmark-multiple", "49.999"])).code, 1);
  const g = await fixture(capture({ v1: { maxAmountRequired: "2501" }, v2: { amount: "2501" } }));
  assert.equal((await runCli(["check", "--fixture", g, "--max-benchmark-multiple", "2.5"])).code, 1);
  assert.equal((await runCli(["check", "--fixture", g, "--max-benchmark-multiple", "2.501"])).code, 0);
});

test("--max-atomic and --max-usdc caps exit 1 when exceeded", async () => {
  const f = await fixture(capture({ v1: { maxAmountRequired: "10000" }, v2: { amount: "10000" } }));
  const a = await runJson(["check", "--fixture", f, "--max-atomic", "9999"]);
  assert.equal(a.code, 1);
  assert.match(rule(a.report, "BUY-BENCHMARK").detail, /--max-atomic/);
  assert.equal((await runCli(["check", "--fixture", f, "--max-atomic", "10000"])).code, 0);
  const u = await runJson(["check", "--fixture", f, "--max-usdc", "0.009999"]);
  assert.equal(u.code, 1);
  assert.match(rule(u.report, "BUY-BENCHMARK").detail, /--max-usdc/);
  assert.equal((await runCli(["check", "--fixture", f, "--max-usdc", "0.01"])).code, 0);
});

test("non-402 status exits 1 (BUY-402)", async () => {
  const base = await mockServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":true}'); });
  const r = await runJson(["check", "--url", base + "/free"]);
  assert.equal(r.code, 1);
  assert.equal(r.report.verdict, "DO_NOT_PAY");
  assert.ok(r.report.failedRules.includes("BUY-402"));
  assert.match(rule(r.report, "BUY-402").detail, /HTTP 200/);
});

test("HTTP 402 missing the v2 header or the v1 body exits 1 (BUY-402)", async () => {
  const noHeader = await fixture(capture({ header: false }));
  const r1 = await runJson(["check", "--fixture", noHeader]);
  assert.equal(r1.code, 1);
  assert.ok(r1.report.failedRules.includes("BUY-402"));
  const noBody = await fixture(capture({ body: false }));
  const r2 = await runJson(["check", "--fixture", noBody]);
  assert.equal(r2.code, 1);
  assert.ok(r2.report.failedRules.includes("BUY-402"));
});

test("--json, --help, --version", async () => {
  const h = await runCli(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /SAFE_TO_PAY/);
  assert.match(h.stdout, /--max-benchmark-multiple/);
  const v = await runCli(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
  const f = await fixture(capture());
  const j = await runCli(["check", "--fixture", f, "--json"]);
  const parsed = JSON.parse(j.stdout);
  assert.equal(parsed.tool, "x402-buyer-preflight");
  assert.deepEqual(parsed.checks.map((c) => c.id), ["BUY-402", "BUY-PARITY", "BUY-PAYTO", "BUY-ASSET", "BUY-FACILITATOR", "BUY-BENCHMARK"]);
});

test("usage errors exit 2", async () => {
  for (const args of [
    ["check"],
    ["check", "--url", "https://a.example", "--fixture", "x.json"],
    ["check", "--fixture", "does-not-exist.json"],
    ["frobnicate"],
    ["check", "--fixture", "x.json", "--bogus"],
    ["check", "--url", "http://example.com/paid"],
    ["check", "--fixture", "x.json", "--max-usdc", "abc"],
  ]) {
    const r = await runCli(args);
    assert.equal(r.code, 2, args.join(" ") + " => " + r.stdout + r.stderr);
  }
  const j = await runCli(["check", "--json"]);
  assert.equal(j.code, 2);
  assert.equal(JSON.parse(j.stdout).verdict, "ERROR");
});
