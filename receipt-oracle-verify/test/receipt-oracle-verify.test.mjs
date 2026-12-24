import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { canonicalJson, canonicalSha256, jwkThumbprint, signOracleJws, loadPublicKey } from "../lib.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rov-"));
const w = (name, data) => { const p = path.join(dir, name); fs.writeFileSync(p, typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data, null, 2)); return p; };
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });

function keypair(name) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  const kid = "aro-" + jwkThumbprint(jwk).slice(0, 16);
  const raw = Buffer.from(jwk.x, "base64url");
  return {
    privateKey, publicKey, kid,
    priv: w(name + ".priv.pem", privateKey.export({ type: "pkcs8", format: "pem" })),
    pem: w(name + ".pub.pem", publicKey.export({ type: "spki", format: "pem" })),
    jwk: w(name + ".jwk.json", { kty: "OKP", crv: "Ed25519", use: "sig", alg: "EdDSA", kid, x: jwk.x }),
    jwks: w(name + ".jwks.json", { keys: [{ kty: "OKP", crv: "Ed25519", kid, x: jwk.x }] }),
    b64: raw.toString("base64"),
    b64url: raw.toString("base64url"),
    hex: raw.toString("hex"),
  };
}

const A = keypair("a");
const B = keypair("b");

// Agent-Receipt-Oracle style envelope, built exactly as 09-receipt-oracle/src/server.mjs issues it.
function oracleEnvelope(k, overrides = {}) {
  const delivered = { city: "Lisbon", temp_c: 18.4 };
  const receipt = {
    receipt_id: "rcpt_" + crypto.randomUUID(),
    issuer: "agent-receipt-oracle",
    kid: k.kid,
    alg: "EdDSA",
    issued_at: "2026-12-24T08:00:00.000Z",
    verdict: "VERIFIED",
    hashes: { expected_sha256: canonicalSha256({ required_fields: ["city", "temp_c"] }), delivered_sha256: canonicalSha256(delivered) },
    task_id: "t1",
    semantic_diff_sha256: canonicalSha256({ missing_fields: [] }),
    ...overrides,
  };
  return {
    receipt_id: receipt.receipt_id,
    verdict: receipt.verdict,
    jws: signOracleJws(receipt, k.privateKey, { keyId: k.kid }),
    receipt,
    hashes: { ...receipt.hashes, receipt_sha256: canonicalSha256(receipt) },
    semantic_diff: { missing_fields: [] },
    delivered,
  };
}

test("oracle envelope verifies with PEM, JWK, JWKS, base64, base64url, and hex public keys", () => {
  const env = oracleEnvelope(A);
  const p = w("oracle.json", env);
  for (const key of [A.pem, A.jwk, A.jwks, A.b64, A.b64url, A.hex]) {
    const r = run("verify", "--receipt", p, "--pubkey", key, "--json");
    assert.equal(r.status, 0, key + " " + r.stdout + r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.verdict, "VALID");
    assert.equal(j.format, "oracle-envelope");
    assert.equal(j.receiptId, env.receipt_id);
    assert.equal(j.keyId, A.kid);
    assert.equal(j.receiptVerdict, "VERIFIED");
  }
  const bare = w("bare.jws", env.jws);
  assert.equal(run("verify", "--receipt", bare, "--pubkey", A.pem).status, 0);
});

test("loadPublicKey converts raw 32-byte keys through the SPKI prefix", () => {
  const fromHex = loadPublicKey(A.hex);
  const fromPem = loadPublicKey(fs.readFileSync(A.pem, "utf8"));
  assert.equal(fromHex.key.export({ type: "spki", format: "der" }).toString("hex"), fromPem.key.export({ type: "spki", format: "der" }).toString("hex"));
  assert.equal(fromHex.thumbprintKid, A.kid);
});

test("generic signed envelope verifies, key order independent", () => {
  const payloadPath = w("payload.json", { zeta: 1, alpha: { b: [3, 2, 1], a: "x" }, issued_at: "2026-12-24T08:00:00.000Z" });
  const out = path.join(dir, "generic.json");
  const s = run("sign", "--payload", payloadPath, "--privkey", A.priv, "--out", out);
  assert.equal(s.status, 0, s.stderr);
  const env = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(env.alg, "Ed25519");
  assert.equal(env.payload.kid, A.kid);
  for (const key of [A.pem, A.jwk, A.b64, A.hex]) assert.equal(run("verify", "--receipt", out, "--pubkey", key).status, 0, key);
  // Reordered keys still verify because verification uses canonical JSON.
  const reordered = { signature: env.signature, payload: Object.fromEntries(Object.entries(env.payload).reverse()) , alg: env.alg };
  assert.equal(run("verify", "--receipt", w("reordered.json", reordered), "--pubkey", A.pem).status, 0);
  // Hex signature.
  const hexSig = { ...env, signature: Buffer.from(env.signature, "base64url").toString("hex") };
  assert.equal(run("verify", "--receipt", w("hexsig.json", hexSig), "--pubkey", A.pem).status, 0);
  // Flat envelope: signed object plus signature field.
  const flat = { ...env.payload, signature: env.signature };
  assert.equal(run("verify", "--receipt", w("flat.json", flat), "--pubkey", A.pem).status, 0);
});

test("oracle format signing round trips", () => {
  const payloadPath = w("op.json", { receipt_id: "rcpt_local", verdict: "VERIFIED", issued_at: "2026-12-24T08:00:00.000Z" });
  const out = path.join(dir, "oracle-signed.json");
  assert.equal(run("sign", "--payload", payloadPath, "--privkey", A.priv, "--format", "oracle", "--out", out).status, 0);
  const r = run("verify", "--receipt", out, "--pubkey", A.jwk, "--json");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(JSON.parse(r.stdout).format, "oracle-envelope");
});

test("tampered receipt fails with exit 1", () => {
  const env = oracleEnvelope(A);
  const [h, p, s] = env.jws.split(".");
  const payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
  payload.verdict = "VERIFIED-TAMPERED";
  const forged = { jws: h + "." + Buffer.from(JSON.stringify(payload)).toString("base64url") + "." + s };
  const r = run("verify", "--receipt", w("forged.json", forged), "--pubkey", A.pem, "--json");
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).verdict, "INVALID");

  const sig = Buffer.from(s, "base64url"); sig[0] ^= 0x01;
  assert.equal(run("verify", "--receipt", w("flipsig.json", { jws: h + "." + p + "." + sig.toString("base64url") }), "--pubkey", A.pem).status, 1);

  const attached = oracleEnvelope(A); attached.receipt.verdict = "MISMATCH";
  const r2 = run("verify", "--receipt", w("attached.json", attached), "--pubkey", A.pem, "--json");
  assert.equal(r2.status, 1);
  assert.ok(JSON.parse(r2.stdout).checks.some((c) => c.id === "receipt_matches_jws" && !c.ok));

  const hashed = oracleEnvelope(A); hashed.hashes.receipt_sha256 = "00".repeat(32);
  assert.equal(run("verify", "--receipt", w("hashed.json", hashed), "--pubkey", A.pem).status, 1);

  const genericPath = path.join(dir, "g2.json");
  run("sign", "--payload", w("gp.json", { amount: 10 }), "--privkey", A.priv, "--out", genericPath);
  const g = JSON.parse(fs.readFileSync(genericPath, "utf8")); g.payload.amount = 11;
  assert.equal(run("verify", "--receipt", w("g2-tampered.json", g), "--pubkey", A.pem).status, 1);
});

test("wrong public key fails with exit 1", () => {
  const p = w("oracle-wrong.json", oracleEnvelope(A));
  for (const key of [B.pem, B.jwk, B.hex]) assert.equal(run("verify", "--receipt", p, "--pubkey", key).status, 1, key);
  const gp = path.join(dir, "g3.json");
  run("sign", "--payload", w("gp3.json", { a: 1 }), "--privkey", A.priv, "--out", gp);
  assert.equal(run("verify", "--receipt", gp, "--pubkey", B.pem).status, 1);
});

test("kid mismatch fails when the key or receipt names a different kid", () => {
  const env = oracleEnvelope(A);
  const wrongKidJwk = w("wrongkid.jwk.json", { ...JSON.parse(fs.readFileSync(A.jwk, "utf8")), kid: "someone-else" });
  const r = run("verify", "--receipt", w("kid.json", env), "--pubkey", wrongKidJwk, "--json");
  assert.equal(r.status, 1);
  assert.ok(JSON.parse(r.stdout).checks.some((c) => c.id === "key_id" && !c.ok));
});

test("--payload hash match exits 0 and mismatch exits 1", () => {
  const env = oracleEnvelope(A);
  const p = w("oracle-payload.json", env);
  const same = w("delivered.json", { temp_c: 18.4, city: "Lisbon" });
  const other = w("delivered-other.json", { city: "Porto", temp_c: 18.4 });
  const ok = run("verify", "--receipt", p, "--pubkey", A.pem, "--payload", same, "--json");
  assert.equal(ok.status, 0, ok.stdout);
  assert.ok(JSON.parse(ok.stdout).checks.some((c) => c.id === "payload_sha256" && c.ok));
  const bad = run("verify", "--receipt", p, "--pubkey", A.pem, "--payload", other, "--json");
  assert.equal(bad.status, 1);
  assert.ok(JSON.parse(bad.stdout).checks.some((c) => c.id === "payload_sha256" && !c.ok));

  const artifact = w("artifact.bin", crypto.randomBytes(64));
  const gp = path.join(dir, "g4.json");
  run("sign", "--payload", w("gp4.json", { artifact_sha256: crypto.createHash("sha256").update(fs.readFileSync(artifact)).digest("hex") }), "--privkey", A.priv, "--out", gp);
  assert.equal(run("verify", "--receipt", gp, "--pubkey", A.pem, "--payload", artifact).status, 0);
  assert.equal(run("verify", "--receipt", gp, "--pubkey", A.pem, "--payload", same).status, 1);
});

test("expired receipt with --now exits 1, unexpired exits 0", () => {
  const gp = path.join(dir, "g5.json");
  const s = run("sign", "--payload", w("gp5.json", { job: "j1" }), "--privkey", A.priv, "--issued-at", "2026-12-24T00:00:00Z", "--expires-at", "2026-12-25T00:00:00Z", "--out", gp);
  assert.equal(s.status, 0, s.stderr);
  assert.equal(run("verify", "--receipt", gp, "--pubkey", A.pem, "--now", "2026-12-24T12:00:00Z").status, 0);
  const exp = run("verify", "--receipt", gp, "--pubkey", A.pem, "--now", "2026-12-26T00:00:00Z", "--json");
  assert.equal(exp.status, 1);
  assert.ok(JSON.parse(exp.stdout).checks.some((c) => c.id === "expires_at" && !c.ok));
  const future = run("verify", "--receipt", gp, "--pubkey", A.pem, "--now", "2026-12-01T00:00:00Z", "--json");
  assert.equal(future.status, 1);
  assert.ok(JSON.parse(future.stdout).checks.some((c) => c.id === "issued_at" && !c.ok));

  const o = w("oracle-exp.json", oracleEnvelope(A, { expires_at: "2026-12-24T09:00:00Z" }));
  assert.equal(run("verify", "--receipt", o, "--pubkey", A.pem, "--now", "2026-12-24T08:30:00Z").status, 0);
  assert.equal(run("verify", "--receipt", o, "--pubkey", A.pem, "--now", "2026-12-24T09:00:00Z").status, 1);
});

test("oracle batch response verifies items and summary", () => {
  const items = [oracleEnvelope(A), oracleEnvelope(A, { verdict: "MISMATCH" })];
  const summary = {
    batch_id: "batch_" + crypto.randomUUID(), issuer: "agent-receipt-oracle", kid: A.kid, issued_at: "2026-12-24T08:00:00.000Z",
    item_count: 2, verdicts: { VERIFIED: 1, MISMATCH: 1, INCOMPLETE: 0 }, errors: 0,
    receipt_ids: items.map((r) => r.receipt_id), receipt_sha256s: items.map((r) => canonicalSha256(r.receipt)),
  };
  const batch = { batch_id: summary.batch_id, item_count: 2, receipts: items, summary, summary_jws: signOracleJws(summary, A.privateKey, { keyId: A.kid }) };
  const r = run("verify", "--receipt", w("batch.json", batch), "--pubkey", A.jwks, "--json");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(JSON.parse(r.stdout).format, "oracle-batch");
  batch.receipts = [items[1], items[0]];
  assert.equal(run("verify", "--receipt", w("batch-swap.json", batch), "--pubkey", A.jwks).status, 1);
});

test("help, version, and usage errors", () => {
  const h = run("--help"); assert.equal(h.status, 0); assert.match(h.stdout, /verify --receipt/);
  const v = run("--version"); assert.equal(v.status, 0); assert.equal(v.stdout.trim(), "1.0.0");
  assert.equal(run().status, 0);
  assert.equal(run("frobnicate").status, 2);
  assert.equal(run("verify").status, 2);
  assert.equal(run("verify", "--receipt", path.join(dir, "missing.json"), "--pubkey", A.pem).status, 2);
  assert.equal(run("verify", "--receipt", w("bad.json", "{not json"), "--pubkey", A.pem).status, 2);
  assert.equal(run("verify", "--receipt", w("oracle-nokey.json", oracleEnvelope(A))).status, 2);
  assert.equal(run("verify", "--receipt", w("oracle-badkey.json", oracleEnvelope(A)), "--pubkey", "not-a-key").status, 2);
  assert.equal(run("verify", "--receipt", w("oracle-badnow.json", oracleEnvelope(A)), "--pubkey", A.pem, "--now", "yesterday-ish").status, 2);
  assert.equal(run("verify", "--receipt", w("oracle-unk.json", oracleEnvelope(A)), "--pubkey", A.pem, "--bogus").status, 2);
  assert.equal(run("sign", "--payload", w("gp6.json", { a: 1 })).status, 2);
});

test("human output names the verdict", () => {
  const r = run("verify", "--receipt", w("oracle-human.json", oracleEnvelope(A)), "--pubkey", A.pem);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^VALID rcpt_/);
  assert.equal(canonicalJson({ b: 1, a: [undefined, 2] }), '{"a":[null,2],"b":1}');
});
