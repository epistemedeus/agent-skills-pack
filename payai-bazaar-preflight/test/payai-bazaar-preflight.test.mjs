import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFile, writeFile, mkdtemp } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import { keccak256, toChecksumAddress, checkPayTo, atomicToUsdc, usdcToAtomic } from "../lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "cli.mjs");
const FIX = (n) => path.join(HERE, "fixtures", n);

const TREASURY = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

const builders = JSON.parse(await readFile(FIX("_builders.json"), "utf8"));
const clone = (o) => JSON.parse(JSON.stringify(o));
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

function dual({ v1 = clone(builders.v1), v2 = clone(builders.v2), status = 402 } = {}) {
  const headers = { "content-type": "application/json" };
  if (v2) headers["payment-required"] = b64(v2);
  return { status, headers, body: v1 };
}

// Local mock 402 servers. Each route returns a canned status, headers, and body.
const routes = new Map();
const seenRequests = [];
let server;
let base;

before(async () => {
  server = http.createServer((req, res) => {
    seenRequests.push({ method: req.method, url: req.url, headers: req.headers });
    const r = routes.get(req.url) || { status: 404, headers: {}, body: { error: "not found" } };
    res.writeHead(r.status, r.headers);
    res.end(r.body === undefined ? "" : JSON.stringify(r.body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

function serve(route, capture) {
  routes.set(route, capture);
  return base + route;
}

// Async spawn keeps this process event loop free so the mock server can answer.
function cli(...args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function jsonCli(...args) {
  const r = await cli(...args, "--json");
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { assert.fail(`stdout is not JSON: ${r.stdout} ${r.stderr}`); }
  return { ...r, json };
}

const rule = (json, id) => json.rules.find((r) => r.id === id);
const details = (json, id) => rule(json, id).details.join(" ");

test("library: keccak-256 and EIP-55 checksum match known vectors", () => {
  assert.equal(keccak256(new TextEncoder().encode("")), "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
  assert.equal(toChecksumAddress(TREASURY), TREASURY);
  assert.equal(toChecksumAddress(BASE_USDC), BASE_USDC);
  assert.equal(toChecksumAddress("0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed"), "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed");
});

test("library: payTo checks and USDC atomic conversion", () => {
  assert.equal(checkPayTo(TREASURY).ok, true);
  assert.equal(checkPayTo(TREASURY.toLowerCase()).ok, true);
  assert.equal(checkPayTo("0x8904df3DE6DFEe6a7C8cc38619d2f17806213Cee").ok, false, "bad checksum");
  assert.equal(checkPayTo("0x0000000000000000000000000000000000000000").ok, false);
  assert.equal(checkPayTo("0x742d35Cc6634C0532925a3b844Bc454e4438f44e").ok, false);
  assert.equal(checkPayTo("0x1234").ok, false);
  assert.equal(checkPayTo(TREASURY, [BASE_USDC]).ok, false, "not in allow list");
  assert.equal(atomicToUsdc(50000n), "0.05");
  assert.equal(atomicToUsdc(1000000n), "1");
  assert.equal(usdcToAtomic("0.05"), 50000n);
  assert.equal(usdcToAtomic("0.0000001"), null);
});

test("(1) valid dual v1+v2 PayAI Bazaar 402 from live mock server exits 0", async () => {
  const url = serve("/valid", dual());
  const r = await jsonCli("check", "--url", url, "--allow-payto", TREASURY, "--max-usdc", "0.05");
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.verdict, "PASS");
  assert.equal(r.json.exitCode, 0);
  assert.deepEqual(r.json.failedRules, []);
  assert.deepEqual(r.json.challenge.versions, [1, 2]);
  assert.equal(r.json.challenge.selected.payTo, TREASURY);
  assert.equal(r.json.challenge.selected.amountUsdc, "0.05");
  assert.equal(r.json.challenge.fallback.buy_url, "https://buy.stripe.com/7sY00keoqbLN899282eZ20F");
  for (const id of ["BAZAAR-402", "BAZAAR-V2-EXT", "BAZAAR-V1-SCHEMA", "BAZAAR-ASSET", "BAZAAR-PAYTO", "BAZAAR-CAP", "BAZAAR-FALLBACK"]) {
    assert.equal(rule(r.json, id).status, "pass", id);
  }
  assert.equal(rule(r.json, "BAZAAR-DRIFT").status, "skip");
});

test("(1b) probe is read-only: no payment headers are ever sent", async () => {
  const url = serve("/readonly", dual());
  assert.equal((await cli("check", "--url", url, "--method", "POST")).code, 0);
  const reqs = seenRequests.filter((q) => q.url === "/readonly");
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].method, "POST");
  for (const h of Object.keys(reqs[0].headers)) {
    assert.ok(!/^(x-payment|payment-signature|payment)$/i.test(h), `unexpected payment header ${h}`);
  }
});

test("(2a) missing extensions.bazaar fails BAZAAR-V2-EXT with exit 1", async () => {
  const v2 = clone(builders.v2);
  delete v2.extensions;
  const r = await jsonCli("check", "--url", serve("/no-bazaar", dual({ v2 })));
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.verdict, "FAIL");
  assert.ok(r.json.failedRules.includes("BAZAAR-V2-EXT"));
  assert.equal(rule(r.json, "BAZAAR-V1-SCHEMA").status, "pass");
});

test("(2b) incomplete extensions.bazaar (no info.output, no schema) fails BAZAAR-V2-EXT", async () => {
  const v2 = clone(builders.v2);
  delete v2.extensions.bazaar.info.output;
  delete v2.extensions.bazaar.schema;
  const r = await jsonCli("check", "--url", serve("/partial-bazaar", dual({ v2 })));
  assert.equal(r.code, 1);
  assert.match(details(r.json, "BAZAAR-V2-EXT"), /info\.output/);
  assert.match(details(r.json, "BAZAAR-V2-EXT"), /schema/);
});

test("(2c) missing v1 outputSchema.input fails BAZAAR-V1-SCHEMA with exit 1", async () => {
  const v1 = clone(builders.v1);
  delete v1.accepts[0].outputSchema;
  const r = await jsonCli("check", "--url", serve("/no-v1-schema", dual({ v1 })));
  assert.equal(r.code, 1);
  assert.ok(r.json.failedRules.includes("BAZAAR-V1-SCHEMA"));
  assert.equal(rule(r.json, "BAZAAR-V2-EXT").status, "pass");
});

test("(2d) v1 outputSchema.input without type or shape fails BAZAAR-V1-SCHEMA", async () => {
  const v1 = clone(builders.v1);
  v1.accepts[0].outputSchema = { input: { description: "nothing useful" } };
  const r = await jsonCli("check", "--url", serve("/bad-v1-schema", dual({ v1 })));
  assert.equal(r.code, 1);
  assert.ok(r.json.failedRules.includes("BAZAAR-V1-SCHEMA"));
});

test("(3) stale catalog quote vs higher live quote and swapped payTo fails BAZAAR-DRIFT", async () => {
  const other = toChecksumAddress("0x8904" + "ab".repeat(18));
  const v1 = clone(builders.v1);
  const v2 = clone(builders.v2);
  v1.accepts[0].maxAmountRequired = "90000";
  v2.accepts[0].amount = "90000";
  v1.accepts[0].payTo = other;
  v2.accepts[0].payTo = other;
  const r = await jsonCli("check", "--url", serve("/drift", dual({ v1, v2 })), "--catalog", FIX("catalog-entry.json"));
  assert.equal(r.code, 1, r.stdout);
  assert.ok(r.json.failedRules.includes("BAZAAR-DRIFT"));
  assert.match(details(r.json, "BAZAAR-DRIFT"), /stale catalog price/);
  assert.match(details(r.json, "BAZAAR-DRIFT"), /higher live quote/);
  assert.match(details(r.json, "BAZAAR-DRIFT"), /payTo changed/);
  assert.equal(r.json.catalog.amountUsdc, "0.05");
});

test("(3b) matching catalog passes; network mismatch fails BAZAAR-DRIFT", async () => {
  const ok = await jsonCli("check", "--fixture", FIX("dual-402.json"), "--catalog", FIX("catalog-entry.json"));
  assert.equal(ok.code, 0, ok.stdout);
  assert.equal(rule(ok.json, "BAZAAR-DRIFT").status, "pass");
  const dir = await mkdtemp(path.join(os.tmpdir(), "pbp-"));
  const cat = path.join(dir, "cat.json");
  await writeFile(cat, JSON.stringify({ amount: "50000", payTo: TREASURY, network: "eip155:137", asset: BASE_USDC }));
  const bad = await jsonCli("check", "--fixture", FIX("dual-402.json"), "--catalog", cat);
  assert.equal(bad.code, 1);
  assert.match(details(bad.json, "BAZAAR-DRIFT"), /network mismatch/);
});

test("(4) placeholder 0x0000 and 0x742d payTo are rejected by BAZAAR-PAYTO", async () => {
  for (const [route, addr] of [
    ["/zero", "0x0000000000000000000000000000000000000000"],
    ["/example", "0x742d35Cc6634C0532925a3b844Bc454e4438f44e"],
  ]) {
    const v1 = clone(builders.v1);
    const v2 = clone(builders.v2);
    v1.accepts[0].payTo = addr;
    v2.accepts[0].payTo = addr;
    const r = await jsonCli("check", "--url", serve(route, dual({ v1, v2 })));
    assert.equal(r.code, 1, addr);
    assert.ok(r.json.failedRules.includes("BAZAAR-PAYTO"), addr);
    assert.match(details(r.json, "BAZAAR-PAYTO"), /placeholder/);
  }
});

test("(4b) malformed payTo and payTo outside --allow-payto fail BAZAAR-PAYTO", async () => {
  const v1 = clone(builders.v1);
  v1.accepts[0].payTo = "0x123";
  const bad = await jsonCli("check", "--url", serve("/short", dual({ v1 })));
  assert.equal(bad.code, 1);
  assert.ok(bad.json.failedRules.includes("BAZAAR-PAYTO"));

  const pinned = await jsonCli("check", "--fixture", FIX("dual-402.json"), "--allow-payto", toChecksumAddress("0x" + "ab".repeat(20)));
  assert.equal(pinned.code, 1);
  assert.match(details(pinned.json, "BAZAAR-PAYTO"), /not in the allowed payTo list/);
});

test("(5) amount over --max-usdc cap fails BAZAAR-CAP with exit 1", async () => {
  const r = await jsonCli("check", "--url", serve("/cap", dual()), "--max-usdc", "0.01");
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.failedRules, ["BAZAAR-CAP"]);
  assert.match(details(r.json, "BAZAAR-CAP"), /0\.05 USDC, above the cap of 0\.01 USDC/);
  const ok = await jsonCli("check", "--url", serve("/cap", dual()), "--max-usdc", "0.050000");
  assert.equal(ok.code, 0);
});

test("BAZAAR-ASSET fails on wrong asset or wrong network for the version", async () => {
  const v2 = clone(builders.v2);
  v2.accepts[0].network = "base";
  v2.accepts[0].asset = TREASURY;
  const r = await jsonCli("check", "--url", serve("/asset", dual({ v2 })));
  assert.equal(r.code, 1);
  assert.match(details(r.json, "BAZAAR-ASSET"), /not Base USDC/);
  assert.match(details(r.json, "BAZAAR-ASSET"), /not eip155:8453/);
});

test("BAZAAR-402 fails when status is not 402 or no accepts are present", async () => {
  const notFound = await jsonCli("check", "--url", serve("/missing", { status: 404, headers: {}, body: {} }));
  assert.equal(notFound.code, 1);
  assert.ok(notFound.json.failedRules.includes("BAZAAR-402"));
  const empty = await jsonCli("check", "--url", serve("/empty402", { status: 402, headers: {}, body: { error: "pay" } }));
  assert.equal(empty.code, 1);
  assert.ok(empty.json.failedRules.includes("BAZAAR-402"));
});

test("BAZAAR-FALLBACK fails on http buy_url and on card price conflated with USDC atomic amount", async () => {
  const v1 = clone(builders.v1);
  v1.stripe_options.buy_url = "http://buy.stripe.com/insecure";
  const a = await jsonCli("check", "--url", serve("/http-buy", dual({ v1 })));
  assert.equal(a.code, 1);
  assert.ok(a.json.failedRules.includes("BAZAAR-FALLBACK"));

  const v1b = clone(builders.v1);
  v1b.stripe_options.amount = "50000";
  const b = await jsonCli("check", "--url", serve("/conflated", dual({ v1: v1b })));
  assert.equal(b.code, 1);
  assert.match(details(b.json, "BAZAAR-FALLBACK"), /conflated/);

  const v1c = clone(builders.v1);
  v1c.stripe_options.currency = "USDC";
  const c = await jsonCli("check", "--url", serve("/card-usdc", dual({ v1: v1c })));
  assert.equal(c.code, 1);
  assert.ok(c.json.failedRules.includes("BAZAAR-FALLBACK"));
});

test("(6) offline fixture, --json output, text output", async () => {
  const r = await jsonCli("check", "--fixture", FIX("dual-402.json"), "--catalog", FIX("catalog-entry.json"), "--max-usdc", "1");
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.tool, "payai-bazaar-preflight");
  assert.equal(r.json.source.kind, "fixture");
  assert.equal(r.json.rules.length, 8);
  const t = await cli("check", "--fixture", FIX("dual-402.json"));
  assert.equal(t.code, 0);
  assert.match(t.stdout, /PASS/);
  assert.match(t.stdout, /BAZAAR-V2-EXT/);
});

test("(6) --help, --version, and usage errors exit 2", async () => {
  const h = await cli("--help");
  assert.equal(h.code, 0);
  assert.match(h.stdout, /--catalog/);
  const v = await cli("--version");
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
  assert.equal((await cli()).code, 2);
  assert.equal((await cli("check")).code, 2);
  assert.equal((await cli("check", "--url", "http://example.com/paid")).code, 2);
  assert.equal((await cli("check", "--fixture", FIX("does-not-exist.json"))).code, 2);
  assert.equal((await cli("check", "--fixture", FIX("dual-402.json"), "--max-usdc", "abc")).code, 2);
  assert.equal((await cli("check", "--fixture", FIX("dual-402.json"), "--bogus")).code, 2);
  assert.equal((await cli("frobnicate")).code, 2);
  const e = await jsonCli("check");
  assert.equal(e.code, 2);
  assert.equal(e.json.exitCode, 2);
  assert.equal(e.json.verdict, "ERROR");
});
