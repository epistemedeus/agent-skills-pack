import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseChallenge, evaluateChallenge, parseAuthenticate, bolt11AmountSats } from "../lib.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");

const PAYEE = "0xddbeE715fEB5232aF1f2B0f07392aAA0c712E572";
const SWAPPED = "0x6573467528C349Fa9b2AFA6993116fC7bE1D10c1";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NANO_ADDR = "nano_3chartsi6ja8ay1qq9x3xegqnnghkh nanom".replace(" ", "").padEnd(65, "1").slice(0, 65);
const LN_INVOICE = "lnbc10u1p3xnhl2pp5jptserfk3zk4qy42tlucycrfwxhydvlemu9pqr93tuzlv9cc7g3sdqhp5";

function x402Body(amount, payTo = PAYEE, extra = {}) {
  return {
    x402Version: 2,
    error: "Payment required",
    accepts: [{
      scheme: "exact", network: "eip155:8453", amount, asset: USDC_BASE, payTo,
      maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2", ...extra },
    }],
  };
}

const routes = {
  "/valid": (base) => ({ headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(x402Body("10000"))).toString("base64") }, body: x402Body("10000") }),
  "/v1-body": () => ({ body: { x402Version: 1, accepts: [{ scheme: "exact", network: "base", maxAmountRequired: "10000", asset: USDC_BASE, payTo: PAYEE, resource: null, maxTimeoutSeconds: 60 }] } }),
  "/raw-json-header": () => ({ headers: { "X-PAYMENT-REQUIRED": JSON.stringify(x402Body("10000")) }, body: "" }),
  "/drift": () => ({ body: x402Body("25000") }),
  "/payee-swap": () => ({ body: x402Body("10000", SWAPPED) }),
  "/usd-priced": () => ({ body: { buy_url: null, payee: "acct_1ExampleMerchant", amount: "0.01", currency: "USD" } }),
  "/mpp-phish": (base) => ({ body: { buy_url: "https://checkout-payments.example.net/pay/abc", payee: "acct_1ExampleMerchant", amount: "1.00", currency: "USD", expires_at: "2099-01-01T00:00:00Z" } }),
  "/mpp-same-origin": (base) => ({ body: { buy_url: base + "/checkout", payee: "acct_1ExampleMerchant", amount: "1.00", currency: "USD" } }),
  "/mpp-header": () => ({ headers: { "WWW-Authenticate": 'Payment id="inv_1", method="stripe", amount="1.00", currency="USD", payee="acct_1ExampleMerchant"' }, body: "" }),
  "/expired": () => ({ body: { buy_url: null, payee: PAYEE, amount: "0.01", currency: "USDC", expires_at: "2020-01-01T00:00:00Z" } }),
  "/xno": () => ({ body: { x402Version: 1, accepts: [{ scheme: "exact", network: "nano", maxAmountRequired: "0.5", asset: "XNO", payTo: NANO_ADDR, maxTimeoutSeconds: 60 }] } }),
  "/sats": () => ({ headers: { "WWW-Authenticate": 'L402 macaroon="AgELbG5k0i8xODc4Mz", invoice="' + LN_INVOICE + '"' }, body: "" }),
  "/ambiguous": () => ({ body: { x402Version: 1, accepts: [{ scheme: "exact", network: "base", maxAmountRequired: "10000", asset: "USDC", payTo: PAYEE }] } }),
  "/free": () => ({ status: 200, body: { ok: true } }),
};

let server;
let base;
const seenPaymentHeaders = [];

before(async () => {
  server = http.createServer((req, res) => {
    for (const h of ["x-payment", "payment-signature", "authorization"]) if (req.headers[h]) seenPaymentHeaders.push(h);
    const route = routes[new URL(req.url, "http://x").pathname];
    if (!route) { res.writeHead(404); res.end(); return; }
    const r = route(base);
    res.writeHead(r.status ?? 402, { "content-type": "application/json", ...(r.headers || {}) });
    res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = "http://127.0.0.1:" + server.address().port;
});

after(() => new Promise((resolve) => server.close(resolve)));

async function cli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args]);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => {
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* human output */ }
      resolve({ code, stdout, stderr, json });
    });
  });
}

async function check(route, extra = []) {
  return await cli(["check", "--url", base + route, "--allow-http-localhost", "--json", ...extra]);
}

async function libCheck(route, opts = {}) {
  const res = await fetch(base + route);
  const body = await res.text();
  return evaluateChallenge(parseChallenge({ status: res.status, url: base + route, headers: res.headers, body }), { allowHttpLocalhost: true, ...opts });
}

const ids = (r) => r.findings.filter((f) => f.severity === "block").map((f) => f.id);

test("valid x402 USDC challenge via base64 PAYMENT-REQUIRED header is ALLOW", async () => {
  const r = await check("/valid", ["--currency", "USDC", "--max-amount", "0.02", "--allow-payee", PAYEE]);
  assert.equal(r.code, 0);
  assert.equal(r.json.verdict, "ALLOW");
  assert.equal(r.json.ok, true);
  assert.equal(r.json.protocol, "x402");
  assert.equal(r.json.challenge.version, 2);
  const sel = r.json.challenge.selected;
  assert.equal(sel.currency, "USDC");
  assert.equal(sel.amount, "0.01");
  assert.equal(sel.amountAtomic, "10000");
  assert.equal(sel.payTo, PAYEE);
  const lib = await libCheck("/valid", { currency: "USDC", maxAmount: "0.02", allowPayees: [PAYEE] });
  assert.equal(lib.verdict, "ALLOW");
});

test("x402 v1 body with maxAmountRequired and raw JSON X-PAYMENT-REQUIRED header parse", async () => {
  const v1 = await check("/v1-body", ["--currency", "USDC"]);
  assert.equal(v1.code, 0);
  assert.equal(v1.json.challenge.version, 1);
  assert.equal(v1.json.challenge.selected.amount, "0.01");
  const raw = await check("/raw-json-header", ["--currency", "USDC"]);
  assert.equal(raw.code, 0);
  assert.deepEqual(raw.json.challenge.sources, ["header:x-payment-required"]);
});

test("price drift above expected is BLOCK with PAY-DRIFT", async () => {
  const r = await check("/drift", ["--currency", "USDC", "--expected-amount", "0.01"]);
  assert.equal(r.code, 1);
  assert.equal(r.json.verdict, "BLOCK");
  assert.ok(ids(r.json).includes("PAY-DRIFT"));
  const tolerant = await check("/drift", ["--currency", "USDC", "--expected-amount", "0.01", "--max-drift-pct", "200"]);
  assert.equal(tolerant.code, 0);
  const lib = await libCheck("/drift", { currency: "USDC", expectedAmount: "0.01" });
  assert.equal(lib.verdict, "BLOCK");
});

test("baseline file drives drift and payee pin", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "x402-preflight-"));
  const baseline = path.join(dir, "baseline.json");
  const first = await check("/valid", ["--currency", "USDC"]);
  await writeFile(baseline, JSON.stringify(first.json));
  const drift = await check("/drift", ["--currency", "USDC", "--baseline", baseline]);
  assert.equal(drift.code, 1);
  assert.ok(ids(drift.json).includes("PAY-DRIFT"));
  const swap = await check("/payee-swap", ["--currency", "USDC", "--baseline", baseline]);
  assert.equal(swap.code, 1);
  assert.ok(ids(swap.json).includes("PAY-ALLOW"));
  const same = await check("/valid", ["--currency", "USDC", "--baseline", baseline]);
  assert.equal(same.code, 0);
});

test("payee swap against --allow-payee is BLOCK with PAY-ALLOW", async () => {
  const r = await check("/payee-swap", ["--currency", "USDC", "--allow-payee", PAYEE]);
  assert.equal(r.code, 1);
  assert.ok(ids(r.json).includes("PAY-ALLOW"));
  const ok = await check("/payee-swap", ["--currency", "USDC", "--allow-payee", SWAPPED.toLowerCase()]);
  assert.equal(ok.code, 0);
});

test("spend cap above --max-amount is BLOCK with PAY-CAP", async () => {
  const r = await check("/drift", ["--currency", "USDC", "--max-amount", "0.02"]);
  assert.equal(r.code, 1);
  assert.ok(ids(r.json).includes("PAY-CAP"));
});

test("currency mismatch USDC expected vs USD challenge is BLOCK with PAY-CURR", async () => {
  const r = await check("/usd-priced", ["--currency", "USDC"]);
  assert.equal(r.code, 1);
  assert.ok(ids(r.json).includes("PAY-CURR"));
  const usd = await check("/usd-priced", ["--currency", "USD"]);
  assert.equal(usd.code, 0);
  assert.equal(usd.json.challenge.selected.currency, "USD");
  const lib = await libCheck("/valid", { currency: "USD" });
  assert.equal(lib.verdict, "BLOCK");
  assert.ok(ids(lib).includes("PAY-CURR"));
});

test("integer USDC amount with symbol asset and no decimals is BLOCK as ambiguous", async () => {
  const r = await check("/ambiguous", ["--currency", "USDC"]);
  assert.equal(r.code, 1);
  assert.ok(ids(r.json).includes("PAY-CURR"));
});

test("explicit decimals 6 normalizes micro-USDC", async () => {
  const body = x402Body("1500000", PAYEE, { decimals: 6 });
  body.accepts[0].asset = "USDC";
  const r = evaluateChallenge(parseChallenge({ status: 402, url: "https://api.example.com/p", headers: {}, body }), { currency: "USDC" });
  assert.equal(r.verdict, "ALLOW");
  assert.equal(r.challenge.selected.amount, "1.5");
  assert.equal(r.challenge.selected.amountAtomic, "1500000");
});

test("MPP cross-origin buy_url is BLOCK with PAY-URL unless host allowed", async () => {
  const r = await check("/mpp-phish", ["--currency", "USD"]);
  assert.equal(r.code, 1);
  assert.equal(r.json.protocol, "mpp");
  assert.ok(ids(r.json).includes("PAY-URL"));
  const allowed = await check("/mpp-phish", ["--currency", "USD", "--allow-buy-host", "checkout-payments.example.net"]);
  assert.equal(allowed.code, 0);
  const same = await check("/mpp-same-origin", ["--currency", "USD"]);
  assert.equal(same.code, 0);
  const lib = await libCheck("/mpp-phish", { currency: "USD" });
  assert.equal(lib.verdict, "BLOCK");
});

test("MPP WWW-Authenticate Payment header parses", async () => {
  const r = await check("/mpp-header", ["--currency", "USD", "--max-amount", "1.00"]);
  assert.equal(r.code, 0);
  assert.equal(r.json.protocol, "mpp");
  assert.equal(r.json.challenge.selected.amount, "1");
  const multi = parseAuthenticate('Bearer realm="api", Payment id="x", amount="3", currency="sats"');
  assert.equal(multi.length, 2);
  assert.equal(multi[1].params.currency, "sats");
});

test("expired challenge is BLOCK with PAY-EXP", async () => {
  const r = await check("/expired", ["--currency", "USDC"]);
  assert.equal(r.code, 1);
  assert.ok(ids(r.json).includes("PAY-EXP"));
  const lib = await libCheck("/expired", { currency: "USDC" });
  assert.equal(lib.verdict, "BLOCK");
});

test("XNO fixture is ALLOW in XNO and BLOCK when sats expected", async () => {
  assert.match(NANO_ADDR, /^nano_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$/);
  const r = await check("/xno", ["--currency", "XNO", "--max-amount", "1", "--allow-payee", NANO_ADDR]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.challenge.selected.currency, "XNO");
  assert.equal(r.json.challenge.selected.amount, "0.5");
  const wrong = await check("/xno", ["--currency", "sats"]);
  assert.equal(wrong.code, 1);
  assert.ok(ids(wrong.json).includes("PAY-CURR"));
});

test("sats L402 fixture reads invoice amount and is ALLOW in sats", async () => {
  assert.deepEqual(bolt11AmountSats(LN_INVOICE), { sats: "1000", exact: true });
  const r = await check("/sats", ["--currency", "sats", "--max-amount", "1000"]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.protocol, "l402");
  assert.equal(r.json.challenge.selected.currency, "sats");
  assert.equal(r.json.challenge.selected.amount, "1000");
  const cap = await check("/sats", ["--currency", "sats", "--max-amount", "999"]);
  assert.equal(cap.code, 1);
  assert.ok(ids(cap.json).includes("PAY-CAP"));
  const xno = await check("/sats", ["--currency", "XNO"]);
  assert.equal(xno.code, 1);
});

test("invalid payee format is BLOCK with PAY-ADDR", async () => {
  const body = x402Body("10000", "0x1234");
  const r = evaluateChallenge(parseChallenge({ status: 402, url: "https://api.example.com/p", headers: {}, body }), {});
  assert.equal(r.verdict, "BLOCK");
  assert.ok(ids(r).includes("PAY-ADDR"));
});

test("http URL without --allow-http-localhost is a usage error, non-402 is BLOCK", async () => {
  const noFlag = await cli(["check", "--url", base + "/valid", "--json"]);
  assert.equal(noFlag.code, 2);
  const free = await check("/free");
  assert.equal(free.code, 1);
  assert.ok(ids(free.json).includes("PAY-CHALLENGE"));
});

test("fixture files work through the CLI", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "x402-preflight-fx-"));
  const fx = path.join(dir, "challenge.json");
  await writeFile(fx, JSON.stringify({ status: 402, url: "https://api.example.com/paid", headers: {}, body: x402Body("10000") }));
  const r = await cli(["check", "--fixture", fx, "--currency", "USDC", "--json"]);
  assert.equal(r.code, 0, r.stdout);
  const bare = path.join(dir, "bare.json");
  await writeFile(bare, JSON.stringify({ ...x402Body("10000"), resource: "https://api.example.com/paid" }));
  assert.equal((await cli(["check", "--fixture", bare, "--json"])).code, 0);
  const bad = path.join(dir, "bad.json");
  await writeFile(bad, "{not json");
  assert.equal((await cli(["check", "--fixture", bad])).code, 2);
});

test("usage errors exit 2, help and version exit 0", async () => {
  assert.equal((await cli([])).code, 2);
  assert.equal((await cli(["check"])).code, 2);
  assert.equal((await cli(["check", "--url", "https://a.example", "--fixture", "x.json"])).code, 2);
  assert.equal((await cli(["check", "--fixture", "nope.json"])).code, 2);
  assert.equal((await cli(["check", "--url", "https://a.example", "--currency", "EUR"])).code, 2);
  assert.equal((await cli(["check", "--url", "https://a.example", "--bogus"])).code, 2);
  assert.equal((await cli(["check", "--fixture", "nope.json", "--max-amount", "abc"])).code, 2);
  const help = await cli(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Exit codes: 0 ALLOW, 1 BLOCK, 2/);
  const v = await cli(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
});

test("human output prints verdict and the preflight never sends payment headers", async () => {
  const r = await cli(["check", "--url", base + "/valid", "--allow-http-localhost"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^ALLOW \(x402\)/);
  assert.match(r.stdout, /amount 0.01 USDC/);
  assert.deepEqual(seenPaymentHeaders, []);
});
