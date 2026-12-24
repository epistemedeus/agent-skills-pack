import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");
const TREASURY = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const OTHER = "0x1234567890123456789012345678901234567890";
const ZERO = "0x0000000000000000000000000000000000000000";
const HARDHAT = "0x742d35Cc6634C0532925a3b844Bc454e4438f44e";
const BUY = "https://buy.stripe.com/7sY00keoqbLN899282eZ20F";

function runCli(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => { stdout += d; });
    p.stderr.on("data", (d) => { stderr += d; });
    p.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

// Mock paid endpoint. Records request headers so tests can prove no payment header is sent.
async function startServer(routes) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    const route = routes[req.url.split("?")[0]];
    if (!route) { res.writeHead(404, { "content-type": "application/json" }); res.end("{}"); return; }
    const r = typeof route === "function" ? route(req) : route;
    res.writeHead(r.status, { "content-type": "application/json", ...(r.headers || {}) });
    res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? {}));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const base = "http://127.0.0.1:" + server.address().port;
  return { base, seen, close: () => new Promise((ok) => server.close(ok)) };
}

const bazaar = () => ({
  info: {
    input: { type: "http", method: "GET", queryParams: { format: "json" } },
    output: { type: "json", example: { ok: true } },
  },
  schema: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: { input: { type: "object", properties: { type: { type: "string", const: "http" } } }, output: { type: "object" } },
    required: ["input"],
  },
});

// Dual v1 + v2 402: v2 in PAYMENT-REQUIRED header, v1 in the JSON body.
function dual402(url, { amount = "50000", payTo = TREASURY, v2 = true, v1 = true, v2net = "eip155:8453", v1net = "base", asset = USDC, buy = BUY, dropOutputSchema = false, catalog } = {}) {
  const headers = {};
  if (v2) {
    headers["payment-required"] = Buffer.from(JSON.stringify({
      x402Version: 2,
      resource: { url, description: "Paid report", mimeType: "application/json" },
      accepts: [{ scheme: "exact", network: v2net, amount, asset, payTo, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }],
      extensions: { bazaar: bazaar() },
    })).toString("base64");
  }
  const v1offer = {
    scheme: "exact", network: v1net, maxAmountRequired: amount, resource: url, description: "Paid report", mimeType: "application/json",
    payTo, maxTimeoutSeconds: 60, asset, extra: { name: "USD Coin", version: "2" },
    outputSchema: { input: { type: "http", method: "GET", queryParams: { format: "json" } }, output: { type: "json" } },
  };
  if (dropOutputSchema) delete v1offer.outputSchema;
  const body = { x402Version: 1, error: "Payment Required", accepts: v1 ? [v1offer] : [] };
  if (buy) body.stripe_options = { buy_url: buy, currency: "USD", label: "Pay by card via Stripe Checkout" };
  return { status: 402, headers, body, catalog };
}

function catalogEntry(url, { amount = "50000", payTo = TREASURY, network = "base", asset = USDC } = {}) {
  return { resource: url, accepts: [{ scheme: "exact", network, maxAmountRequired: amount, asset, payTo }] };
}

async function withTmp(fn) {
  const dir = await mkdtemp(join(tmpdir(), "x402-bazaar-audit-"));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
async function jsonFile(dir, name, data) { const p = join(dir, name); await writeFile(p, JSON.stringify(data, null, 2)); return p; }

function noPaymentHeaders(seen) {
  for (const s of seen) for (const k of Object.keys(s.headers)) assert.ok(!/payment|signature/i.test(k) || k === "accept", "unexpected header " + k);
}

test("clean dual v1+v2 live match with catalog exits 0", async () => {
  const srv = await startServer({});
  try {
    const url = srv.base + "/paid";
    srv.routes = null;
    const s2 = await startServer({ "/paid": dual402(url) });
    try {
      await withTmp(async (dir) => {
        const cat = await jsonFile(dir, "cat.json", catalogEntry(s2.base + "/paid"));
        const r = await runCli(["audit", "--url", s2.base + "/paid", "--catalog", cat, "--allow-payto", TREASURY, "--max-usdc", "0.05", "--json"]);
        assert.equal(r.code, 0, r.stdout + r.stderr);
        const j = JSON.parse(r.stdout);
        assert.equal(j.verdict, "PASS");
        assert.equal(j.mode, "single");
        const res = j.results[0];
        assert.deepEqual(res.versions, [1, 2]);
        for (const id of ["BZ-402-STATUS", "BZ-V2-EXT", "BZ-V1-OUT", "BZ-CAT-PRICE", "BZ-CAT-PAYTO", "BZ-CAT-NET", "BZ-MAX-USDC", "BZ-FALLBACK"]) {
          assert.equal(res.rules.find((x) => x.id === id).status, "pass", id);
        }
        assert.equal(res.live.payTo, TREASURY);
        assert.equal(res.live.amountUsdc, "0.05");
        noPaymentHeaders(s2.seen);
      });
    } finally { await s2.close(); }
  } finally { await srv.close(); }
});

test("missing extensions.bazaar exits 1", async () => {
  const s = await startServer({ "/paid": (() => { const d = dual402("x"); const h = JSON.parse(Buffer.from(d.headers["payment-required"], "base64").toString()); delete h.extensions; d.headers["payment-required"] = Buffer.from(JSON.stringify(h)).toString("base64"); return d; })() });
  try {
    const r = await runCli(["audit", "--url", s.base + "/paid", "--json"]);
    assert.equal(r.code, 1, r.stdout);
    assert.ok(JSON.parse(r.stdout).results[0].failedRules.includes("BZ-V2-EXT"));
  } finally { await s.close(); }
});

test("v2-only endpoint without v1 outputSchema.input exits 1, and v1 offer missing outputSchema exits 1", async () => {
  const s = await startServer({ "/v2only": dual402("a", { v1: false }), "/nov1schema": dual402("b", { dropOutputSchema: true }) });
  try {
    for (const p of ["/v2only", "/nov1schema"]) {
      const r = await runCli(["audit", "--url", s.base + p, "--json"]);
      assert.equal(r.code, 1, p + r.stdout);
      assert.ok(JSON.parse(r.stdout).results[0].failedRules.includes("BZ-V1-OUT"), p);
    }
  } finally { await s.close(); }
});

test("non-402 status or missing challenge exits 1 on BZ-402-STATUS", async () => {
  const s = await startServer({ "/ok": { status: 200, body: { ok: true } } });
  try {
    const r = await runCli(["audit", "--url", s.base + "/ok", "--json"]);
    assert.equal(r.code, 1);
    assert.ok(JSON.parse(r.stdout).results[0].failedRules.includes("BZ-402-STATUS"));
  } finally { await s.close(); }
});

test("catalog vs live price drift exits 1 (upward and stale)", async () => {
  const s = await startServer({ "/up": dual402("u", { amount: "90000" }), "/down": dual402("d", { amount: "20000" }) });
  try {
    await withTmp(async (dir) => {
      for (const [p, word] of [["/up", "upward drift"], ["/down", "stale mismatch"]]) {
        const cat = await jsonFile(dir, p.slice(1) + ".json", catalogEntry(s.base + p));
        const r = await runCli(["audit", "--url", s.base + p, "--catalog", cat, "--json"]);
        assert.equal(r.code, 1, p + r.stdout);
        const res = JSON.parse(r.stdout).results[0];
        assert.ok(res.failedRules.includes("BZ-CAT-PRICE"), p);
        assert.ok(res.rules.find((x) => x.id === "BZ-CAT-PRICE").details.join(" ").includes(word));
      }
    });
  } finally { await s.close(); }
});

test("catalog vs live payTo swap exits 1", async () => {
  const s = await startServer({ "/paid": dual402("p", { payTo: OTHER }) });
  try {
    await withTmp(async (dir) => {
      const cat = await jsonFile(dir, "cat.json", catalogEntry(s.base + "/paid"));
      const r = await runCli(["audit", "--url", s.base + "/paid", "--catalog", cat, "--json"]);
      assert.equal(r.code, 1, r.stdout);
      const res = JSON.parse(r.stdout).results[0];
      assert.ok(res.failedRules.includes("BZ-CAT-PAYTO"));
      assert.ok(res.rules.find((x) => x.id === "BZ-CAT-PAYTO").details.join(" ").includes("payTo swap"));
    });
  } finally { await s.close(); }
});

test("placeholder 0x0000 and 0x742d payTo rejected, and --allow-payto pin enforced", async () => {
  const s = await startServer({ "/zero": dual402("z", { payTo: ZERO }), "/hh": dual402("h", { payTo: HARDHAT }), "/other": dual402("o", { payTo: OTHER }) });
  try {
    for (const p of ["/zero", "/hh"]) {
      const r = await runCli(["audit", "--url", s.base + p, "--json"]);
      assert.equal(r.code, 1, p);
      assert.ok(JSON.parse(r.stdout).results[0].failedRules.includes("BZ-CAT-PAYTO"), p);
    }
    const r = await runCli(["audit", "--url", s.base + "/other", "--allow-payto", TREASURY, "--json"]);
    assert.equal(r.code, 1);
    assert.ok(JSON.parse(r.stdout).results[0].failedRules.includes("BZ-CAT-PAYTO"));
    await withTmp(async (dir) => {
      const cat = await jsonFile(dir, "cat.json", catalogEntry(s.base + "/other", { payTo: ZERO }));
      const s2 = await startServer({ "/other": dual402("o") });
      try {
        const c = JSON.parse(await (await import("node:fs/promises")).readFile(cat, "utf8"));
        c.resource = s2.base + "/other";
        await writeFile(cat, JSON.stringify(c));
        const rr = await runCli(["audit", "--url", s2.base + "/other", "--catalog", cat, "--json"]);
        assert.equal(rr.code, 1);
        assert.ok(JSON.parse(rr.stdout).results[0].failedRules.includes("BZ-CAT-PAYTO"));
      } finally { await s2.close(); }
    });
  } finally { await s.close(); }
});

test("wrong asset or wrong network exits 1 on BZ-CAT-NET", async () => {
  const s = await startServer({
    "/asset": dual402("a", { asset: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" }),
    "/net": dual402("n", { v2net: "eip155:1", v1net: "ethereum" }),
  });
  try {
    for (const p of ["/asset", "/net"]) {
      const r = await runCli(["audit", "--url", s.base + p, "--json"]);
      assert.equal(r.code, 1, p + r.stdout);
      assert.ok(JSON.parse(r.stdout).results[0].failedRules.includes("BZ-CAT-NET"), p);
    }
    await withTmp(async (dir) => {
      const cat = await jsonFile(dir, "cat.json", catalogEntry(s.base + "/asset", { network: "solana" }));
      const s2 = await startServer({ "/asset": dual402("a") });
      try {
        const r = await runCli(["audit", "--url", s2.base + "/asset", "--catalog", cat, "--json"]);
        assert.equal(r.code, 1);
        assert.ok(JSON.parse(r.stdout).results[0].failedRules.includes("BZ-CAT-NET"));
      } finally { await s2.close(); }
    });
  } finally { await s.close(); }
});

test("--max-usdc cap exits 1 when live quote is above the cap", async () => {
  const s = await startServer({ "/paid": dual402("p", { amount: "250000" }) });
  try {
    const r = await runCli(["audit", "--url", s.base + "/paid", "--max-usdc", "0.1", "--json"]);
    assert.equal(r.code, 1);
    assert.ok(JSON.parse(r.stdout).results[0].failedRules.includes("BZ-MAX-USDC"));
    const ok = await runCli(["audit", "--url", s.base + "/paid", "--max-usdc", "0.25", "--json"]);
    assert.equal(ok.code, 0, ok.stdout);
  } finally { await s.close(); }
});

test("batch catalog audit over items[] prints per-endpoint table and aggregate counts", async () => {
  const holder = {};
  const s = await startServer({
    "/a": () => dual402(holder.base + "/a"),
    "/b": () => dual402(holder.base + "/b", { amount: "80000" }),
    "/c": () => dual402(holder.base + "/c", { payTo: ZERO }),
  });
  holder.base = s.base;
  try {
    await withTmp(async (dir) => {
      const cat = await jsonFile(dir, "list.json", { items: [catalogEntry(s.base + "/a"), catalogEntry(s.base + "/b"), catalogEntry(s.base + "/c")] });
      const j = await runCli(["audit", "--catalog", cat, "--json"]);
      assert.equal(j.code, 1, j.stdout + j.stderr);
      const rep = JSON.parse(j.stdout);
      assert.equal(rep.mode, "batch");
      assert.deepEqual(rep.summary, { total: 3, passed: 1, failed: 2, errors: 0 });
      assert.deepEqual(rep.results.map((r) => r.verdict), ["PASS", "FAIL", "FAIL"]);
      assert.ok(rep.results[1].failedRules.includes("BZ-CAT-PRICE"));
      assert.ok(rep.results[2].failedRules.includes("BZ-CAT-PAYTO"));
      const t = await runCli(["audit", "--catalog", cat]);
      assert.equal(t.code, 1);
      assert.match(t.stdout, /VERDICT\s+HTTP\s+RESOURCE\s+FAILED RULES/);
      assert.match(t.stdout, /total 3, passed 1, failed 2/);
      const res = await jsonFile(dir, "res.json", { resources: [catalogEntry(s.base + "/a")] });
      const ok = await runCli(["audit", "--catalog", res, "--json"]);
      assert.equal(ok.code, 0, ok.stdout);
      assert.equal(JSON.parse(ok.stdout).summary.passed, 1);
      noPaymentHeaders(s.seen);
    });
  } finally { await s.close(); }
});

test("catalog fetched from a URL works", async () => {
  const holder = {};
  const s = await startServer({
    "/paid": () => dual402(holder.base + "/paid"),
    "/catalog": () => ({ status: 200, body: catalogEntry(holder.base + "/paid") }),
  });
  holder.base = s.base;
  try {
    const r = await runCli(["audit", "--url", s.base + "/paid", "--catalog", s.base + "/catalog", "--json"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).results[0].rules.find((x) => x.id === "BZ-CAT-PRICE").status, "pass");
  } finally { await s.close(); }
});

test("Stripe buy_url must be https and separate from USDC amounts", async () => {
  const s = await startServer({
    "/http": dual402("h", { buy: "http://buy.stripe.com/7sY00keoqbLN899282eZ20F" }),
    "/none": dual402("n", { buy: null }),
    "/mixed": (() => { const d = dual402("m"); d.body.stripe_options.payTo = TREASURY; return d; })(),
  });
  try {
    const bad = await runCli(["audit", "--url", s.base + "/http", "--json"]);
    assert.equal(bad.code, 1);
    assert.ok(JSON.parse(bad.stdout).results[0].failedRules.includes("BZ-FALLBACK"));
    const mixed = await runCli(["audit", "--url", s.base + "/mixed", "--json"]);
    assert.equal(mixed.code, 1);
    assert.ok(JSON.parse(mixed.stdout).results[0].failedRules.includes("BZ-FALLBACK"));
    const none = await runCli(["audit", "--url", s.base + "/none", "--json"]);
    assert.equal(none.code, 0, none.stdout);
    assert.equal(JSON.parse(none.stdout).results[0].rules.find((x) => x.id === "BZ-FALLBACK").status, "skip");
  } finally { await s.close(); }
});

test("offline --fixture with catalog exits 0 and POST method is sent", async () => {
  await withTmp(async (dir) => {
    const fx = dual402("https://api.example.com/paid");
    const f = await jsonFile(dir, "fx.json", { status: 402, url: "https://api.example.com/paid", headers: fx.headers, body: fx.body });
    const cat = await jsonFile(dir, "cat.json", catalogEntry("https://api.example.com/paid"));
    const r = await runCli(["audit", "--fixture", f, "--catalog", cat, "--json"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).verdict, "PASS");
  });
  const s = await startServer({ "/paid": dual402("p") });
  try {
    const r = await runCli(["audit", "--url", s.base + "/paid", "--method", "POST", "--json"]);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(s.seen[0].method, "POST");
  } finally { await s.close(); }
});

test("text output, --help, --version", async () => {
  const h = await runCli(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /audit \[--url/);
  assert.match(h.stdout, /BZ-CAT-PRICE/);
  const v = await runCli(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
  await withTmp(async (dir) => {
    const fx = dual402("https://api.example.com/paid");
    const f = await jsonFile(dir, "fx.json", { status: 402, url: "https://api.example.com/paid", headers: fx.headers, body: fx.body });
    const r = await runCli(["audit", "--fixture", f]);
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /^x402-bazaar-audit 1\.0\.0: PASS/);
    assert.match(r.stdout, /\[PASS\] BZ-V2-EXT/);
  });
});

test("usage and runtime errors exit 2", async () => {
  for (const args of [[], ["audit"], ["bogus"], ["audit", "--url", "ftp://example.com/x"], ["audit", "--fixture", "/nonexistent/fx.json"], ["audit", "--url", "https://example.com", "--method", "PUT"], ["audit", "--fixture", "x", "--max-usdc", "abc"], ["audit", "--unknown"], ["audit", "--url", "https://example.com", "--fixture", "x"]]) {
    const r = await runCli(args);
    assert.equal(r.code, 2, JSON.stringify(args) + " => " + r.code + r.stdout + r.stderr);
  }
  const j = await runCli(["audit", "--json"]);
  assert.equal(j.code, 2);
  assert.equal(JSON.parse(j.stdout).exitCode, 2);
  const down = await runCli(["audit", "--url", "http://127.0.0.1:9/paid", "--timeout", "2000", "--json"]);
  assert.equal(down.code, 2);
});
