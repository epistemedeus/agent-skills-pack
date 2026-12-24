import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  toChecksumAddress, checkPayTo, decodeBase64Json, validateAgainstSchema, checkBazaar,
  listedEndpoints, auditChallenge, resolveTarget, UsageError,
} from "../lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "..", "cli.mjs");
const TREASURY = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PLACEHOLDER_742D = "0x742d35Cc6634C0532925a3b844Bc454e4438f44e";
const ZERO = "0x0000000000000000000000000000000000000000";
const BUY = "https://samedaydesk.com/first-use-report";

let tmp;
const servers = [];
const seen = [];

before(async () => { tmp = await mkdtemp(path.join(tmpdir(), "x402-discovery-")); });
after(async () => {
  for (const s of servers) { s.closeAllConnections?.(); await new Promise((r) => s.close(r)); }
  await rm(tmp, { recursive: true, force: true });
});

const bazaarSchema = () => ({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  required: ["input", "output"],
  additionalProperties: false,
  properties: {
    input: {
      type: "object",
      required: ["type", "method"],
      properties: { type: { type: "string", const: "http" }, method: { type: "string", enum: ["GET", "POST"] }, queryParams: { type: "object" } },
    },
    output: { type: "object", required: ["type", "example"], properties: { type: { type: "string", const: "json" }, example: { type: "object" } } },
  },
});
const bazaar = (method = "GET") => ({
  info: { input: { type: "http", method, queryParams: { url: "https://example.com/" } }, output: { type: "json", example: { ok: true } } },
  schema: bazaarSchema(),
});

function v2Doc(o = {}, ext = { bazaar: bazaar() }) {
  return {
    x402Version: 2, error: "Payment Required", resource: { url: "https://api.example.com/paid" },
    accepts: [{ scheme: "exact", network: "eip155:8453", amount: "1000", asset: USDC, payTo: TREASURY, maxTimeoutSeconds: 300, ...o }],
    ...(ext ? { extensions: ext } : {}),
  };
}
function v1Body(o = {}, { discoverable = true, outputSchema = true, ext = null, buy = true } = {}) {
  const input = { type: "http", method: "GET", ...(discoverable ? { discoverable: true } : {}) };
  return {
    x402Version: 1, error: "Payment Required",
    accepts: [
      { scheme: "exact", network: "eip155:8453", amount: "1000", asset: USDC, payTo: TREASURY, maxTimeoutSeconds: 300 },
      { scheme: "exact", network: "base", maxAmountRequired: "1000", asset: USDC, payTo: TREASURY, maxTimeoutSeconds: 300, ...(outputSchema ? { outputSchema: { input, output: { type: "object" } } } : {}), ...o },
    ],
    ...(ext ? { extensions: ext } : {}),
    ...(buy ? { usd_fallback: { label: "USD Audit", currency: "USD", buy_url: BUY } } : {}),
  };
}
function challenge({ status = 402, header = true, v2 = {}, v2ext, body = {}, bodyOpts = {}, rawHeader } = {}) {
  const headers = { "content-type": "application/json" };
  if (rawHeader !== undefined) headers["payment-required"] = rawHeader;
  else if (header) headers["payment-required"] = Buffer.from(JSON.stringify(v2Doc(v2, v2ext === undefined ? { bazaar: bazaar() } : v2ext))).toString("base64");
  return { status, headers, body: status === 402 ? v1Body(body, bodyOpts) : { error: "nope" } };
}
function wellKnown(origin, o = {}) {
  return {
    x402Version: 2, service: "mock-paid",
    price: { currency: "USDC", amount_atomic: "1000", network: "eip155:8453", asset: USDC, payTo: TREASURY },
    endpoints: [
      { method: "GET", url: origin + "/paid", path: "/paid", amount: "1000", network: "eip155:8453", asset: USDC, payTo: TREASURY },
      { method: "POST", url: origin + "/paid", path: "/paid", amount: "1000", network: "eip155:8453", asset: USDC, payTo: TREASURY },
    ],
    usd_fallback: { currency: "USD", buy_url: BUY },
    ...o,
  };
}

// routes: { "/paid": challenge | fn(req) -> challenge, "/.well-known/x402": doc | null }
async function mockServer(build) {
  let origin = "";
  const s = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    const routes = build(origin);
    const route = routes[req.url];
    if (route === undefined || route === null) { res.writeHead(404, { "content-type": "application/json" }); res.end("{}"); return; }
    if (req.url === "/.well-known/x402") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(route)); return; }
    const cap = typeof route === "function" ? route(req) : route;
    if (cap.delayMs) { setTimeout(() => { res.writeHead(cap.status, cap.headers); res.end(JSON.stringify(cap.body)); }, cap.delayMs); return; }
    res.writeHead(cap.status, cap.headers);
    res.end(cap.rawBody !== undefined ? cap.rawBody : JSON.stringify(cap.body));
  });
  servers.push(s);
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  origin = "http://127.0.0.1:" + s.address().port;
  return origin;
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
const runJson = async (args) => { const r = await runCli([...args, "--json"]); return { ...r, json: JSON.parse(r.stdout) }; };
const finding = (rep, id, scope) => rep.findings.find((f) => f.id === id && (scope === undefined || f.scope === scope));

const goodDomain = () => mockServer((o) => ({ "/.well-known/x402": wellKnown(o), "/paid": (req) => challenge({}) && withMethod(challenge({}), req) }));
function withMethod(cap, req) {
  const h = cap.headers["payment-required"];
  if (!h) return cap;
  const doc = JSON.parse(Buffer.from(h, "base64").toString("utf8"));
  if (doc.extensions?.bazaar?.info?.input) doc.extensions.bazaar.info.input.method = req.method;
  return { ...cap, headers: { ...cap.headers, "payment-required": Buffer.from(JSON.stringify(doc)).toString("base64") } };
}

test("library: EIP-55 checksum and payTo placeholder rejection", () => {
  assert.equal(toChecksumAddress(TREASURY.toLowerCase()), TREASURY);
  assert.equal(checkPayTo(TREASURY).ok, true);
  assert.equal(checkPayTo(TREASURY.toLowerCase()).ok, true);
  assert.match(checkPayTo(ZERO).reason, /zero address/);
  assert.match(checkPayTo(PLACEHOLDER_742D).reason, /0x742d/);
  assert.match(checkPayTo("0x0000" + TREASURY.slice(6)).reason, /0x0000/);
  assert.match(checkPayTo("not-an-address").reason, /40-hex/);
  assert.match(checkPayTo(undefined).reason, /missing/);
  assert.match(checkPayTo("0x8904df3de6dfee6a7c8cc38619d2f17806213cee".replace("d", "D")).reason + checkPayTo("0x8904DF3DE6DFEe6a7C8cc38619d2f17806213Cee").reason, /checksum/);
});

test("library: base64 JSON header decoding accepts standard and url-safe base64", () => {
  const doc = v2Doc();
  const b64 = Buffer.from(JSON.stringify(doc)).toString("base64");
  assert.deepEqual(decodeBase64Json(b64).json, doc);
  assert.deepEqual(decodeBase64Json(Buffer.from(JSON.stringify(doc)).toString("base64url")).json, doc);
  assert.equal(decodeBase64Json("%%%").ok, false);
  assert.equal(decodeBase64Json("").ok, false);
});

test("library: schema validator catches type, required, const, and additionalProperties errors", () => {
  const s = bazaarSchema();
  assert.deepEqual(validateAgainstSchema(bazaar().info, s), []);
  const bad = bazaar().info;
  bad.input.queryParams = "x";
  bad.output = { type: "text" };
  const errs = validateAgainstSchema(bad, s);
  assert.ok(errs.some((e) => e.includes("queryParams")));
  const errs2 = validateAgainstSchema({ input: { type: "http", method: "GET" }, output: { type: "text", example: {} }, extra: 1 }, s);
  assert.ok(errs2.some((e) => e.includes("const")));
  assert.ok(errs2.some((e) => e.includes("additional property")));
  assert.ok(validateAgainstSchema({ input: {} }, s).some((e) => e.includes("missing required")));
});

test("library: checkBazaar requires info.input, info.output, and schema", () => {
  assert.equal(checkBazaar(bazaar(), "GET").ok, true);
  assert.equal(checkBazaar(undefined, "GET").ok, false);
  assert.equal(checkBazaar({ info: { input: { type: "http", method: "GET" } }, schema: bazaarSchema() }, "GET").ok, false);
  assert.equal(checkBazaar({ info: bazaar().info }, "GET").ok, false);
  const w = checkBazaar(bazaar(), "POST");
  assert.equal(w.ok, true);
  assert.equal(w.warnings.length, 1);
});

test("library: listedEndpoints reads url, path, resources, and string entries", () => {
  const o = "https://api.example.com";
  assert.deepEqual(listedEndpoints({ endpoints: [{ method: "post", path: "/a" }, "/b", { url: o + "/a" }] }, o).map((e) => e.method + " " + e.url),
    ["POST " + o + "/a", "GET " + o + "/b", "GET " + o + "/a"]);
  assert.equal(listedEndpoints({ resources: [{ resource: o + "/r" }] }, o).length, 1);
  assert.equal(listedEndpoints({}, o).length, 0);
});

test("library: auditChallenge scores a clean capture 100", () => {
  const cap = { ...challenge({}), url: "https://api.example.com/paid", error: null };
  const r = auditChallenge(cap, { method: "GET" });
  assert.equal(r.score, 100);
  assert.equal(r.atomicAmount, "1000");
  assert.equal(r.usdcAmount, "0.001000");
  assert.ok(r.findings.every((f) => f.status === "pass"));
});

test("library: resolveTarget classifies domains, well-known URLs, endpoints, and rejects bad input", async () => {
  assert.equal((await resolveTarget("https://api.example.com")).kind, "domain");
  assert.equal((await resolveTarget("https://api.example.com/.well-known/x402")).wellKnownUrl, "https://api.example.com/.well-known/x402");
  const ep = await resolveTarget("https://api.example.com/paid");
  assert.equal(ep.kind, "endpoint");
  assert.equal(ep.wellKnownUrl, "https://api.example.com/.well-known/x402");
  await assert.rejects(resolveTarget("http://api.example.com"), UsageError);
  await assert.rejects(resolveTarget("no-such-file.json"), UsageError);
  const f = path.join(tmp, "wk.json");
  await writeFile(f, JSON.stringify(wellKnown("https://api.example.com")));
  assert.equal((await resolveTarget(f)).kind, "file");
});

test("cli: --help and --version exit 0", async () => {
  const h = await runCli(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /Usage:/);
  assert.match(h.stdout, /Exit codes:/);
  const v = await runCli(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "0.9.0");
});

test("cli: usage errors exit 2", async () => {
  for (const args of [[], ["--bogus", "https://a.example"], ["https://a.example", "--method", "PUT"], ["https://a.example", "--timeout", "0"], ["https://a.example", "https://b.example"], ["http://example.com"], ["missing-file.json"], ["--timeout"]]) {
    const r = await runCli(args);
    assert.equal(r.code, 2, JSON.stringify(args) + " -> " + r.code + " " + r.stderr);
  }
  const j = await runJson([]);
  assert.equal(j.code, 2);
  assert.equal(j.json.exitCode, 2);
  assert.equal(j.json.verdict, "ERROR");
});

test("cli: clean domain audits well-known plus every listed endpoint, PASS 100", async () => {
  const o = await goodDomain();
  const r = await runJson([o]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.verdict, "PASS");
  assert.equal(r.json.score, 100);
  assert.equal(r.json.mode, "domain");
  assert.deepEqual(r.json.endpoints.map((e) => e.method), ["GET", "POST"]);
  assert.equal(r.json.stripeFallback.buyUrl, BUY);
  assert.equal(r.json.counts.fail, 0);
  assert.ok(r.json.findings.every((f) => ["pass", "warn", "fail"].includes(f.status)));
});

test("cli: probes are unpaid and carry X-Pilot-QA: 1", async () => {
  seen.length = 0;
  const o = await goodDomain();
  await runCli([o]);
  assert.ok(seen.length >= 3);
  for (const s of seen) {
    assert.equal(s.headers["x-pilot-qa"], "1");
    for (const k of Object.keys(s.headers)) assert.ok(!/^(x-payment|payment-signature|payment)$/.test(k), "payment header sent: " + k);
  }
  assert.ok(seen.some((s) => s.method === "POST" && s.url === "/paid"));
});

test("cli: paid endpoint URL audits that endpoint and the domain well-known", async () => {
  const o = await goodDomain();
  const r = await runJson([o + "/paid"]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.mode, "endpoint");
  assert.equal(r.json.endpoints.length, 1);
  assert.equal(r.json.wellKnown.present, true);
});

test("cli: /.well-known/x402 URL is treated as the domain", async () => {
  const o = await goodDomain();
  const r = await runJson([o + "/.well-known/x402"]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.mode, "domain");
  assert.equal(r.json.endpoints.length, 2);
});

test("cli: --method overrides the listed methods", async () => {
  const o = await goodDomain();
  const r = await runJson([o, "--method", "POST"]);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json.endpoints.map((e) => e.method), ["POST", "POST"]);
});

test("cli: text output prints score, findings, and the USD checkout on its own line", async () => {
  const o = await goodDomain();
  const r = await runCli([o]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /PASS {2}score 100\/100/);
  assert.match(r.stdout, /\[PASS\] bazaar-extension/);
  const usdLine = r.stdout.split("\n").find((l) => l.startsWith("card checkout (USD)"));
  assert.ok(usdLine.includes(BUY));
  assert.ok(!/USDC/.test(usdLine));
});

async function failCase(route, id, extra = []) {
  const o = await mockServer((org) => ({ "/.well-known/x402": wellKnown(org), "/paid": route }));
  const r = await runJson([o, ...extra]);
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.verdict, "FAIL");
  assert.ok(r.json.score < 100);
  const f = r.json.findings.find((x) => x.id === id && x.status === "fail");
  assert.ok(f, "expected failing " + id + " in " + r.stdout);
  return { r, f };
}

test("cli: missing PAYMENT-REQUIRED header fails", async () => {
  await failCase(challenge({ header: false }), "v2-payment-required");
});

test("cli: undecodable PAYMENT-REQUIRED header fails", async () => {
  const { f } = await failCase(challenge({ rawHeader: "!!not-base64!!" }), "v2-payment-required");
  assert.match(f.message, /could not be decoded/);
});

test("cli: missing extensions.bazaar fails", async () => {
  await failCase(challenge({ v2ext: null }), "bazaar-extension");
});

test("cli: bazaar info that violates its schema fails", async () => {
  const b = bazaar();
  b.info.output = { type: "json" };
  const { f } = await failCase(challenge({ v2ext: { bazaar: b } }), "bazaar-extension");
  assert.match(f.message, /does not conform/);
});

test("cli: bazaar in the JSON body is accepted when the header lacks it", async () => {
  const o = await mockServer((org) => ({ "/.well-known/x402": wellKnown(org), "/paid": challenge({ v2ext: null, bodyOpts: { ext: { bazaar: bazaar() } } }) }));
  const r = await runJson([o]);
  assert.equal(r.code, 0, r.stdout);
  assert.match(finding(r.json, "bazaar-extension").message, /JSON body/);
});

test("cli: v1 body without outputSchema.input fails", async () => {
  await failCase(challenge({ bodyOpts: { outputSchema: false } }), "v1-output-schema");
});

test("cli: v1 outputSchema.input without discoverable warns but passes", async () => {
  const o = await mockServer((org) => ({ "/.well-known/x402": wellKnown(org), "/paid": challenge({ bodyOpts: { discoverable: false } }) }));
  const r = await runJson([o]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(finding(r.json, "v1-output-schema").status, "warn");
  assert.ok(r.json.score < 100);
});

test("cli: v1/v2 amount mismatch fails parity", async () => {
  const { f } = await failCase(challenge({ v2: { amount: "2000" } }), "quote-parity");
  assert.match(f.message, /amount differs/);
});

test("cli: v1/v2 payTo mismatch fails parity", async () => {
  const other = "0x1111111111111111111111111111111111111111";
  await failCase(challenge({ v2: { payTo: other } }), "quote-parity");
});

test("cli: placeholder payTo addresses fail", async () => {
  for (const p of [ZERO, PLACEHOLDER_742D]) {
    const { f } = await failCase(challenge({ v2: { payTo: p }, body: { payTo: p } }), "payto");
    assert.match(f.message, /placeholder/);
  }
});

test("cli: wrong asset or network fails", async () => {
  await failCase(challenge({ v2: { asset: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" }, body: { asset: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" } }), "asset-network");
  await failCase(challenge({ v2: { network: "eip155:1" }, body: { network: "eip155:1" } }), "asset-network");
});

test("cli: endpoint answering HTTP 200 fails", async () => {
  const { f } = await failCase({ status: 200, headers: { "content-type": "application/json" }, body: { ok: true } }, "http-402");
  assert.match(f.message, /HTTP 200/);
});

test("cli: missing /.well-known/x402 fails for a domain", async () => {
  const o = await mockServer(() => ({ "/paid": challenge({}) }));
  const r = await runJson([o]);
  assert.equal(r.code, 1);
  assert.equal(finding(r.json, "well-known-x402").status, "fail");
  assert.equal(finding(r.json, "paid-endpoints-probed").status, "fail");
});

test("cli: well-known listing that disagrees with the live quote fails", async () => {
  const o = await mockServer((org) => ({ "/.well-known/x402": wellKnown(org, { endpoints: [{ method: "GET", path: "/paid", amount: "5000", payTo: TREASURY, asset: USDC, network: "base" }] }), "/paid": challenge({}) }));
  const r = await runJson([o]);
  assert.equal(r.code, 1);
  assert.match(finding(r.json, "listing-live-consistency").message, /listed 5000 vs live 1000/);
});

test("cli: well-known with top-level payTo and amount_atomic entries passes pricing", async () => {
  const o = await mockServer((org) => ({
    "/.well-known/x402": { x402Version: 2, service: "tv", payTo: TREASURY, network: "eip155:8453", asset: USDC, endpoints: [{ method: "GET", url: org + "/paid", price_usdc: "0.001", amount_atomic: "1000", currency: "USDC" }] },
    "/paid": challenge({}),
  }));
  const r = await runJson([o]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(finding(r.json, "well-known-pricing").status, "pass");
});

test("cli: missing Stripe buy_url warns and still passes", async () => {
  const o = await mockServer((org) => {
    const wk = wellKnown(org);
    delete wk.usd_fallback;
    return { "/.well-known/x402": wk, "/paid": challenge({ bodyOpts: { buy: false } }) };
  });
  const r = await runJson([o]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(finding(r.json, "stripe-buy-url").status, "warn");
  assert.equal(r.json.stripeFallback, null);
});

test("cli: non-https or non-USD buy_url fails", async () => {
  const o = await mockServer((org) => ({ "/.well-known/x402": wellKnown(org, { usd_fallback: { currency: "USD", buy_url: "http://pay.example.com/x" } }), "/paid": challenge({}) }));
  const r = await runJson([o]);
  assert.equal(r.code, 1);
  assert.equal(finding(r.json, "stripe-buy-url").status, "fail");
});

test("cli: local snapshot bundle of well-known plus captured challenges is audited offline", async () => {
  const cap = challenge({});
  const f = path.join(tmp, "bundle.json");
  await writeFile(f, JSON.stringify({
    origin: "https://api.example.com",
    wellKnown: wellKnown("https://api.example.com"),
    challenges: [
      { url: "https://api.example.com/paid", method: "GET", status: 402, headers: cap.headers, body: cap.body },
      { url: "https://api.example.com/paid", method: "POST", status: 402, headers: challenge({ v2ext: { bazaar: bazaar("POST") } }).headers, body: JSON.stringify(cap.body) },
    ],
  }));
  const r = await runJson([f]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.mode, "file");
  assert.equal(r.json.endpoints.length, 2);
  assert.equal(r.json.score, 100);
});

test("cli: local snapshot of one captured 402 response", async () => {
  const cap = challenge({ v2: { payTo: PLACEHOLDER_742D }, body: { payTo: PLACEHOLDER_742D } });
  const f = path.join(tmp, "capture.json");
  await writeFile(f, JSON.stringify({ url: "https://api.example.com/paid", method: "GET", status: 402, headers: cap.headers, body: cap.body }));
  const r = await runJson([f]);
  assert.equal(r.code, 1);
  assert.equal(r.json.endpoints.length, 1);
  assert.equal(finding(r.json, "payto").status, "fail");
});

test("cli: local well-known document only warns that no live challenge was audited", async () => {
  const f = path.join(tmp, "wk-only.json");
  await writeFile(f, JSON.stringify(wellKnown("https://api.example.com")));
  const r = await runJson([f]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(finding(r.json, "paid-endpoints-probed").status, "warn");
});

test("cli: request timeout is honored and reported as a failure", async () => {
  const o = await mockServer((org) => ({ "/.well-known/x402": wellKnown(org), "/paid": { ...challenge({}), delayMs: 1500 } }));
  const r = await runJson([o, "--timeout", "300"]);
  assert.equal(r.code, 1);
  assert.match(finding(r.json, "http-402").message, /timeout/);
});

test("package: metadata is v0.9.0, ESM, zero dependencies", async () => {
  const pkg = JSON.parse(await readFile(path.resolve(HERE, "..", "package.json"), "utf8"));
  assert.equal(pkg.version, "0.9.0");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.bin["x402-discovery-auditor"], "./cli.mjs");
  assert.equal(pkg.scripts.test, "node --test");
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
});
