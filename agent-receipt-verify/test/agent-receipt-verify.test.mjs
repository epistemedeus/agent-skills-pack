import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { canonicalJson, canonicalSha256, jwkThumbprint, thumbprintKid } from "../lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "cli.mjs");
const FIX = path.join(HERE, "fixtures");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arv-"));
const w = (name, data) => { const p = path.join(dir, name); fs.writeFileSync(p, typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data, null, 2)); return p; };

// Async spawn so the in-process HTTP server can answer the CLI's JWKS fetch.
function run(...args) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, ...args]);
    let stdout = "", stderr = "";
    c.stdout.on("data", (d) => { stdout += d; });
    c.stderr.on("data", (d) => { stderr += d; });
    c.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}
const runIn = (input, ...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", input });

function keypair(name, kidOverride = null) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  const kid = kidOverride ?? thumbprintKid(jwk);
  const pub = { kty: "OKP", crv: "Ed25519", use: "sig", alg: "EdDSA", kid, x: jwk.x };
  return { name, privateKey, publicKey, kid, pub, jwks: { keys: [pub] }, pem: publicKey.export({ type: "spki", format: "pem" }).toString() };
}

const signJws = (payload, k, kid = k.kid) => {
  const input = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid })).toString("base64url") + "." + Buffer.from(canonicalJson(payload)).toString("base64url");
  return input + "." + crypto.sign(null, Buffer.from(input, "ascii"), k.privateKey).toString("base64url");
};

const DELIVERED = { city: "Lisbon", temp_c: 18.4 };

// Built exactly as 09-receipt-oracle/src/server.mjs issueReceipt does.
function oracleEnvelope(k, overrides = {}) {
  const receipt = {
    receipt_id: "rcpt_" + crypto.randomUUID(), issuer: "agent-receipt-oracle", kid: k.kid, alg: "EdDSA",
    issued_at: "2026-12-24T08:00:00.000Z", verdict: "VERIFIED",
    hashes: { expected_sha256: canonicalSha256({ required_fields: ["city", "temp_c"] }), delivered_sha256: canonicalSha256(DELIVERED) },
    task_id: "t1", semantic_diff_sha256: canonicalSha256({ missing_fields: [] }), ...overrides,
  };
  return {
    receipt_id: receipt.receipt_id, verdict: receipt.verdict, jws: signJws(receipt, k), receipt,
    hashes: { ...receipt.hashes, receipt_sha256: canonicalSha256(receipt) }, semantic_diff: { missing_fields: [] },
  };
}

function batchResponse(k) {
  const items = [oracleEnvelope(k), oracleEnvelope(k, { verdict: "MISMATCH" })].map((r, index) => ({ index, ...r }));
  const verdicts = { VERIFIED: 1, MISMATCH: 1, INCOMPLETE: 0 };
  const summary = {
    batch_id: "batch_" + crypto.randomUUID(), issuer: "agent-receipt-oracle", kid: k.kid, issued_at: "2026-12-24T08:00:00.000Z",
    item_count: 2, verdicts, errors: 0, receipt_ids: items.map((r) => r.receipt_id), receipt_sha256s: items.map((r) => r.hashes.receipt_sha256),
  };
  summary.batch_sha256 = canonicalSha256({ receipts: summary.receipt_sha256s, verdicts });
  return { batch_id: summary.batch_id, item_count: 2, verdicts, receipts: items, summary, summary_jws: signJws(summary, k) };
}

function genericEnvelope(k, overrides = {}) {
  const payload = { receipt_id: "dlv_1", kid: k.kid, issued_at: "2026-12-24T08:00:00.000Z", expires_at: "2026-12-25T08:00:00.000Z", payload_sha256: canonicalSha256(DELIVERED), ...overrides };
  return { payload, signature: crypto.sign(null, Buffer.from(canonicalJson(payload), "utf8"), k.privateKey).toString("base64url"), alg: "Ed25519", kid: k.kid };
}

const A = keypair("a");
const B = keypair("b");
const aJwks = w("a.jwks.json", A.jwks);

let server, base, hits = [];
before(async () => {
  server = http.createServer((req, res) => {
    hits.push(req.method + " " + req.url);
    if (req.method === "GET" && req.url === "/.well-known/jwks.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(A.jwks));
    } else { res.writeHead(404); res.end("{}"); }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port;
});
after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test("(1) offline JWKS file: compact EdDSA JWS and Agent-Receipt-Oracle envelope exit 0", async () => {
  const env = oracleEnvelope(A);
  const r1 = await run("verify", "--receipt", w("env.json", env), "--jwks", aJwks, "--json");
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  const j1 = JSON.parse(r1.stdout);
  assert.equal(j1.verdict, "VALID");
  assert.equal(j1.format, "oracle-envelope");
  assert.equal(j1.keyId, A.kid);
  assert.equal(j1.receiptVerdict, "VERIFIED");

  const r2 = await run("verify", "--receipt", w("compact.jws", env.jws), "--jwks", aJwks);
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.match(r2.stdout, /^VALID .*\(compact-jws\)/);

  const r3 = await run("verify", "--receipt", w("batch.json", batchResponse(A)), "--jwks", aJwks, "--json");
  assert.equal(r3.status, 0, r3.stdout + r3.stderr);
  assert.equal(JSON.parse(r3.stdout).format, "batch");

  const r4 = await run("verify", "--receipt", w("generic.json", genericEnvelope(A)), "--jwks", aJwks, "--now", "2026-12-24T12:00:00Z", "--json");
  assert.equal(r4.status, 0, r4.stdout + r4.stderr);
  assert.equal(JSON.parse(r4.stdout).format, "generic");

  const stdin = runIn(JSON.stringify(env), "verify", "--receipt", "-", "--jwks", aJwks);
  assert.equal(stdin.status, 0, stdin.stdout + stdin.stderr);
});

test("(1b) real Agent-Receipt-Oracle receipt and JWKS from 09-receipt-oracle verify offline", async () => {
  const r = await run("verify", "--receipt", path.join(FIX, "real-envelope.json"), "--jwks", path.join(FIX, "real-jwks.json"), "--payload", w("delivered.json", DELIVERED), "--json");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.keyId, "aro-kZQMEZKHa_LVQSG7");
  assert.ok(j.checks.some((c) => c.id === "payload_sha256" && c.ok));
});

test("(1c) SPKI PEM and single JWK key sources exit 0", async () => {
  const env = w("env-pem.json", oracleEnvelope(A));
  assert.equal((await run("verify", "--receipt", env, "--jwks", w("a.pub.pem", A.pem))).status, 0);
  assert.equal((await run("verify", "--receipt", env, "--jwks", w("a.jwk.json", A.pub))).status, 0);
});

test("(2) read-only /.well-known/jwks.json URL fetch from local server exits 0", async () => {
  hits = [];
  const r = await run("verify", "--receipt", w("env-url.json", oracleEnvelope(A)), "--jwks", base + "/.well-known/jwks.json", "--json");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.keyTransport, "http");
  assert.equal(j.keySource, base + "/.well-known/jwks.json");
  assert.deepEqual(hits, ["GET /.well-known/jwks.json"]);

  const c = await run("jwks-check", base + "/.well-known/jwks.json", "--json");
  assert.equal(c.status, 0, c.stdout + c.stderr);
  assert.equal(JSON.parse(c.stdout).ed25519Count, 1);
});

test("(3) tampered payload, wrong kid, wrong key, expired receipt exit 1", async () => {
  const env = oracleEnvelope(A);
  const [h, p, s] = env.jws.split(".");
  const forged = { ...env.receipt, verdict: "VERIFIED", task_id: "t2" };
  const tampered = { ...env, jws: h + "." + Buffer.from(canonicalJson(forged)).toString("base64url") + "." + s, receipt: forged };
  const t1 = await run("verify", "--receipt", w("tampered.json", tampered), "--jwks", aJwks, "--json");
  assert.equal(t1.status, 1);
  assert.ok(JSON.parse(t1.stdout).checks.some((c) => c.id === "signature" && !c.ok));

  const attached = { ...env, receipt: { ...env.receipt, verdict: "MISMATCH" } };
  assert.equal((await run("verify", "--receipt", w("attached.json", attached), "--jwks", aJwks)).status, 1);

  const wrongKid = { ...env, jws: signJws(env.receipt, A, "aro-notarealkeyid00") };
  const t2 = await run("verify", "--receipt", w("wrongkid.json", wrongKid), "--jwks", aJwks, "--json");
  assert.equal(t2.status, 1);
  assert.ok(JSON.parse(t2.stdout).checks.some((c) => c.id === "key_lookup" && !c.ok));

  const t3 = await run("verify", "--receipt", w("env3.json", env), "--jwks", w("b.jwks.json", B.jwks), "--json");
  assert.equal(t3.status, 1);

  const sameKidOtherKey = { keys: [{ ...B.pub, kid: A.kid }] };
  const t3b = await run("verify", "--receipt", w("env3.json", env), "--jwks", w("b-as-a.jwks.json", sameKidOtherKey), "--json");
  assert.equal(t3b.status, 1);
  assert.ok(JSON.parse(t3b.stdout).checks.some((c) => !c.ok && (c.id === "kid_thumbprint" || c.id === "signature")));

  const exp = oracleEnvelope(A, { expires_at: "2026-12-24T09:00:00.000Z" });
  const t4 = await run("verify", "--receipt", w("expired.json", exp), "--jwks", aJwks, "--now", "2026-12-24T10:00:00Z", "--json");
  assert.equal(t4.status, 1);
  assert.ok(JSON.parse(t4.stdout).checks.some((c) => c.id === "expires_at" && !c.ok));
  assert.equal((await run("verify", "--receipt", w("expired.json", exp), "--jwks", aJwks, "--now", "2026-12-24T08:30:00Z")).status, 0);

  const g = genericEnvelope(A);
  g.payload.payload_sha256 = "00".repeat(32);
  assert.equal((await run("verify", "--receipt", w("generic-tampered.json", g), "--jwks", aJwks)).status, 1);
});

test("(4) --payload SHA-256 match exits 0, mismatch exits 1", async () => {
  const env = w("env-payload.json", oracleEnvelope(A));
  const ok = await run("verify", "--receipt", env, "--jwks", aJwks, "--payload", w("delivered.json", DELIVERED), "--json");
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.ok(JSON.parse(ok.stdout).checks.some((c) => c.id === "payload_sha256" && c.ok));

  const rawEnv = w("env-raw.json", oracleEnvelope(A, { hashes: { delivered_sha256: crypto.createHash("sha256").update("hello artifact\n").digest("hex") } }));
  assert.equal((await run("verify", "--receipt", rawEnv, "--jwks", aJwks, "--payload", w("artifact.txt", "hello artifact\n"))).status, 0);

  const bad = await run("verify", "--receipt", env, "--jwks", aJwks, "--payload", w("other.json", { city: "Porto", temp_c: 12 }), "--json");
  assert.equal(bad.status, 1);
  assert.ok(JSON.parse(bad.stdout).checks.some((c) => c.id === "payload_sha256" && !c.ok));
});

test("(5) jwks-check valid exits 0, invalid exits 1", async () => {
  const good = await run("jwks-check", aJwks, "--json");
  assert.equal(good.status, 0, good.stdout + good.stderr);
  const gj = JSON.parse(good.stdout);
  assert.equal(gj.verdict, "VALID");
  assert.equal(gj.keys[0].thumbprintKid, "aro-" + jwkThumbprint(A.pub).slice(0, 16));

  const multi = await run("jwks-check", w("multi.jwks.json", { keys: [{ kty: "RSA", kid: "r1", n: "AQAB", e: "AQAB" }, A.pub, B.pub] }));
  assert.equal(multi.status, 0, multi.stdout + multi.stderr);

  for (const [name, doc] of [
    ["nokid", { keys: [{ ...A.pub, kid: undefined }] }],
    ["shortx", { keys: [{ ...A.pub, x: "AAAA" }] }],
    ["badthumb", { keys: [{ ...A.pub, kid: B.kid }] }],
    ["none", { keys: [{ kty: "EC", crv: "P-256", kid: "e1" }] }],
    ["empty", { keys: [] }],
  ]) {
    const r = await run("jwks-check", w(name + ".jwks.json", doc), "--json");
    assert.equal(r.status, 1, name + ": " + r.stdout);
    assert.equal(JSON.parse(r.stdout).verdict, "INVALID");
  }
});

test("(6) --json, --help, --version, usage errors exit 2", async () => {
  const env = w("env6.json", oracleEnvelope(A));
  const j = await run("verify", "--receipt", env, "--jwks", aJwks, "--json");
  const parsed = JSON.parse(j.stdout);
  for (const k of ["ok", "verdict", "format", "checks", "receiptId", "keyId", "issuedAt", "checkedAt", "keySource"]) assert.ok(k in parsed, "missing " + k);
  assert.ok(parsed.checks.every((c) => typeof c.id === "string" && typeof c.ok === "boolean" && typeof c.message === "string"));

  const help = await run("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /jwks-check/);
  const ver = await run("--version");
  assert.equal(ver.status, 0);
  assert.equal(ver.stdout.trim(), "1.0.0");

  assert.equal((await run("verify", "--jwks", aJwks)).status, 2);
  assert.equal((await run("verify", "--receipt", env)).status, 2);
  assert.equal((await run("verify", "--receipt", env, "--jwks", aJwks, "--bogus")).status, 2);
  assert.equal((await run("verify", "--receipt", w("bad.txt", "not json"), "--jwks", aJwks)).status, 2);
  assert.equal((await run("verify", "--receipt", env, "--jwks", aJwks, "--now", "yesterday-ish")).status, 2);
  assert.equal((await run("verify", "--receipt", env, "--jwks", path.join(dir, "missing.json"))).status, 2);
  assert.equal((await run("verify", "--receipt", env, "--jwks", base + "/nope")).status, 2);
  assert.equal((await run("jwks-check")).status, 2);
  assert.equal((await run("jwks-check", w("notjson.txt", "{nope"))).status, 2);
  assert.equal((await run("frobnicate")).status, 2);
});
