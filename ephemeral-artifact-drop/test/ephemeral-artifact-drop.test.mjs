import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { mkdtemp, writeFile, readFile, rm, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalJson, signingPayload, buildEnvelope, verifyEnvelope, keyIdOf } from "../lib.mjs";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");

let tmp;
const children = [];

before(async () => { tmp = await mkdtemp(path.join(tmpdir(), "ead-test-")); });
after(async () => {
  for (const c of children) { try { c.kill("SIGTERM"); } catch { /* gone */ } }
  await rm(tmp, { recursive: true, force: true });
});

let n = 0;
const p = (...parts) => path.join(tmp, ...parts);

function runCli(args, { input, env } = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, ...args], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...(env || {}) } });
    const stdout = [];
    let stderr = "";
    c.stdout.on("data", (d) => stdout.push(d));
    c.stderr.on("data", (d) => { stderr += d; });
    c.on("close", (code) => {
      const buf = Buffer.concat(stdout);
      resolve({ code, stdout: buf.toString("utf8"), stdoutBuf: buf, stderr });
    });
    if (input !== undefined) c.stdin.end(input); else c.stdin.end();
  });
}

async function runJson(args, opts) {
  const r = await runCli([...args, "--json"], opts);
  return { ...r, report: JSON.parse(r.stdout) };
}

async function startServer(storeDir) {
  const c = spawn(process.execPath, [CLI, "serve", "--port", "0", "--store-dir", storeDir, "--json"], { stdio: ["ignore", "pipe", "pipe"] });
  children.push(c);
  const url = await new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error("serve did not start")), 5000);
    c.stdout.on("data", (d) => {
      out += d;
      if (out.includes("\n")) { clearTimeout(timer); resolve(JSON.parse(out.split("\n")[0]).url); }
    });
    c.on("exit", (code) => { clearTimeout(timer); reject(new Error("serve exited " + code)); });
  });
  return { url, child: c };
}

async function makeKeys(name) {
  const dir = p(name);
  const r = await runJson(["keygen", "--out-dir", dir]);
  assert.equal(r.code, 0);
  return { dir, ...r.report };
}

async function makeFile(name, content) {
  const f = p(name);
  await writeFile(f, content);
  return f;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("--help prints usage and exits 0", async () => {
  const r = await runCli(["--help"]);
  assert.equal(r.code, 0);
  for (const c of ["keygen", "drop", "fetch", "verify", "serve"]) assert.match(r.stdout, new RegExp("\\b" + c + "\\b"));
});

test("--version prints 1.0.0", async () => {
  const r = await runCli(["--version"]);
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), "ephemeral-artifact-drop 1.0.0");
});

test("unknown command and unknown flag exit 2", async () => {
  assert.equal((await runCli(["frobnicate"])).code, 2);
  assert.equal((await runCli(["drop", "x", "--bogus"])).code, 2);
  const j = await runJson(["drop"]);
  assert.equal(j.code, 2);
  assert.equal(j.report.exitCode, 2);
});

test("keygen writes Ed25519 private.pem and public.pem with matching keyId", async () => {
  const k = await makeKeys("keys-a");
  const priv = await readFile(k.privateKeyPath, "utf8");
  const pub = await readFile(k.publicKeyPath, "utf8");
  assert.match(priv, /BEGIN PRIVATE KEY/);
  assert.match(pub, /BEGIN PUBLIC KEY/);
  assert.equal(crypto.createPrivateKey(priv).asymmetricKeyType, "ed25519");
  const der = crypto.createPublicKey(pub).export({ type: "spki", format: "der" });
  assert.equal(k.keyId, crypto.createHash("sha256").update(der).digest("hex").slice(0, 16));
  assert.equal((await stat(k.privateKeyPath)).mode & 0o777, 0o600);
});

test("canonical JSON sorts keys recursively and signing payload excludes signature", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } }), '{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}');
  const { envelope } = buildEnvelope({ bytes: Buffer.from("x"), filename: "x.txt" });
  const signed = JSON.parse(signingPayload(envelope).toString());
  assert.equal("signatureBase64" in signed, false);
  assert.equal(signed.payloadBase64, envelope.payloadBase64);
});

test("local drop then fetch round trip returns identical bytes", async () => {
  const k = await makeKeys("keys-b");
  const content = crypto.randomBytes(5000);
  const f = await makeFile("blob-" + (++n) + ".bin", content);
  const store = p("store-b");
  const d = await runJson(["drop", f, "--key", k.privateKeyPath, "--store-dir", store]);
  assert.equal(d.code, 0);
  assert.equal(d.report.storage, "local");
  assert.equal(d.report.keyId, k.keyId);
  assert.equal(d.report.ephemeralKey, false);
  assert.equal(d.report.sha256, crypto.createHash("sha256").update(content).digest("hex"));
  assert.equal(d.report.sizeBytes, content.length);
  assert.ok((await readdir(store)).includes(d.report.id + ".json"));

  const out = p("blob-out.bin");
  const g = await runJson(["fetch", d.report.id, "--store-dir", store, "--out", out, "--pubkey", k.publicKeyPath]);
  assert.equal(g.code, 0);
  assert.equal(g.report.status, "VERIFIED");
  assert.equal(g.report.pinnedKey, true);
  assert.deepEqual(await readFile(out), content);

  const raw = await runCli(["fetch", d.report.id, "--store-dir", store]);
  assert.equal(raw.code, 0);
  assert.deepEqual(raw.stdoutBuf, content);
});

test("drop without --key generates an ephemeral keypair and reports publicKeyPem", async () => {
  const f = await makeFile("eph.txt", "ephemeral payload");
  const store = p("store-eph");
  const d = await runJson(["drop", f, "--store-dir", store]);
  assert.equal(d.code, 0);
  assert.equal(d.report.ephemeralKey, true);
  assert.match(d.report.publicKeyPem, /BEGIN PUBLIC KEY/);
  assert.equal(d.report.contentType, "text/plain");
  const env = JSON.parse(await readFile(d.report.path, "utf8"));
  assert.equal(env.version, "1");
  assert.equal(env.keyId, keyIdOf(crypto.createPublicKey(env.publicKeyPem)));
  const g = await runJson(["fetch", d.report.id, "--store-dir", store]);
  assert.equal(g.code, 0);
  assert.equal(g.report.pinnedKey, false);
});

test("drop reads stdin with -", async () => {
  const store = p("store-stdin");
  const d = await runJson(["drop", "-", "--store-dir", store, "--content-type", "application/json"], { input: '{"hello":"world"}' });
  assert.equal(d.code, 0);
  assert.equal(d.report.filename, "stdin");
  assert.equal(d.report.contentType, "application/json");
  const raw = await runCli(["fetch", d.report.id, "--store-dir", store]);
  assert.equal(raw.stdout, '{"hello":"world"}');
});

test("verify accepts a stored envelope offline and checks --payload", async () => {
  const f = await makeFile("v.txt", "verify me");
  const store = p("store-v");
  const d = await runJson(["drop", f, "--store-dir", store]);
  const v = await runJson(["verify", d.report.path, "--payload", f]);
  assert.equal(v.code, 0);
  assert.equal(v.report.status, "VALID");
  assert.ok(v.report.checks.some((c) => c.id === "ENV-PAYLOAD-FILE" && c.ok));
  const other = await makeFile("v-other.txt", "verify me not");
  const bad = await runJson(["verify", d.report.path, "--payload", other]);
  assert.equal(bad.code, 1);
  assert.equal(bad.report.status, "HASH_MISMATCH");
});

test("tampered payload is rejected by fetch and verify", async () => {
  const f = await makeFile("t.txt", "original payload");
  const store = p("store-t");
  const d = await runJson(["drop", f, "--store-dir", store]);
  const env = JSON.parse(await readFile(d.report.path, "utf8"));
  env.payloadBase64 = Buffer.from("tampered payload").toString("base64");
  await writeFile(d.report.path, JSON.stringify(env));
  const v = await runJson(["verify", d.report.path]);
  assert.equal(v.code, 1);
  assert.equal(v.report.valid, false);
  const g = await runJson(["fetch", d.report.id, "--store-dir", store, "--out", p("t-out.txt")]);
  assert.equal(g.code, 1);
  assert.equal(await readFile(p("t-out.txt")).then(() => true, () => false), false);
});

test("tampered metadata (expiresAt extension) breaks the signature", async () => {
  const { envelope } = buildEnvelope({ bytes: Buffer.from("m"), filename: "m.txt", ttlSeconds: 1 });
  envelope.expiresAt = new Date(Date.now() + 86400000).toISOString();
  const v = verifyEnvelope(envelope);
  assert.equal(v.valid, false);
  assert.equal(v.status, "INVALID_SIGNATURE");
});

test("wrong pinned public key is rejected", async () => {
  const a = await makeKeys("keys-wa");
  const b = await makeKeys("keys-wb");
  const f = await makeFile("w.txt", "pinned");
  const store = p("store-w");
  const d = await runJson(["drop", f, "--store-dir", store, "--key", a.privateKeyPath]);
  const ok = await runJson(["verify", d.report.path, "--pubkey", a.publicKeyPath]);
  assert.equal(ok.code, 0);
  assert.equal(ok.report.pinnedKey, true);
  const v = await runJson(["verify", d.report.path, "--pubkey", b.publicKeyPath]);
  assert.equal(v.code, 1);
  assert.equal(v.report.pinnedKey, true);
  const g = await runJson(["fetch", d.report.id, "--store-dir", store, "--pubkey", b.publicKeyPath]);
  assert.equal(g.code, 1);
  assert.equal(g.report.status, "INVALID_SIGNATURE");
});

test("TTL expiry is rejected by fetch and verify, --ignore-expiry overrides verify only", async () => {
  const f = await makeFile("ttl.txt", "short lived");
  const store = p("store-ttl");
  const d = await runJson(["drop", f, "--store-dir", store, "--ttl", "1"]);
  assert.equal(d.code, 0);
  await sleep(1300);
  const v0 = await runJson(["verify", d.report.path]);
  assert.equal(v0.code, 1);
  assert.equal(v0.report.status, "EXPIRED");
  const g = await runJson(["fetch", d.report.id, "--store-dir", store]);
  assert.equal(g.code, 1);
  assert.equal(g.report.status, "EXPIRED");
  const d2 = await runJson(["drop", f, "--store-dir", store, "--ttl", "1"]);
  await sleep(1300);
  const v = await runJson(["verify", d2.report.path]);
  assert.equal(v.code, 1);
  assert.equal(v.report.status, "EXPIRED");
  const vi = await runJson(["verify", d2.report.path, "--ignore-expiry"]);
  assert.equal(vi.code, 0);
  assert.equal(vi.report.expired, true);
});

test("maxReads burn-after-reading: one read succeeds, the next fails and the file is purged", async () => {
  const f = await makeFile("burn.txt", "read once");
  const store = p("store-burn");
  const d = await runJson(["drop", f, "--store-dir", store, "--max-reads", "1"]);
  assert.equal(d.report.maxReads, 1);
  const g1 = await runCli(["fetch", d.report.id, "--store-dir", store]);
  assert.equal(g1.code, 0);
  assert.equal(g1.stdout, "read once");
  assert.equal((await readdir(store)).includes(d.report.id + ".json"), false);
  const g2 = await runJson(["fetch", d.report.id, "--store-dir", store]);
  assert.equal(g2.code, 1);
  assert.equal(g2.report.status, "NOT_FOUND");
});

test("maxReads 2 allows two reads and tracks remaining reads", async () => {
  const f = await makeFile("two.txt", "twice");
  const store = p("store-two");
  const d = await runJson(["drop", f, "--store-dir", store, "--max-reads", "2"]);
  const g1 = await runJson(["fetch", d.report.id, "--store-dir", store]);
  assert.equal(g1.code, 0);
  assert.equal(g1.report.reads, 1);
  assert.equal(g1.report.remainingReads, 1);
  const g2 = await runJson(["fetch", d.report.id, "--store-dir", store]);
  assert.equal(g2.code, 0);
  assert.equal(g2.report.remainingReads, 0);
  assert.equal((await runCli(["fetch", d.report.id, "--store-dir", store])).code, 1);
});

test("remote drop and fetch through the built-in serve server, POST carries X-Pilot-QA: 1", async () => {
  const { url } = await startServer(p("srv-a"));
  const health = await fetch(url + "/healthz");
  assert.equal(health.status, 200);
  const k = await makeKeys("keys-r");
  const f = await makeFile("remote.json", '{"remote":true}');
  const d = await runJson(["drop", f, "--endpoint", url, "--key", k.privateKeyPath, "--ttl", "600"]);
  assert.equal(d.code, 0);
  assert.equal(d.report.storage, "remote");
  assert.equal(d.report.url, url + "/artifacts/" + d.report.id);

  const out = p("remote-out.json");
  const g = await runJson(["fetch", d.report.id, "--endpoint", url, "--out", out, "--pubkey", k.publicKeyPath]);
  assert.equal(g.code, 0);
  assert.equal(g.report.pinnedKey, true);
  assert.equal(await readFile(out, "utf8"), '{"remote":true}');

  const byUrl = await runCli(["fetch", d.report.url]);
  assert.equal(byUrl.code, 0);
  assert.equal(byUrl.stdout, '{"remote":true}');

  const env = buildEnvelope({ bytes: Buffer.from("hdr"), filename: "h.txt", privateKey: crypto.createPrivateKey(await readFile(k.privateKeyPath)) }).envelope;
  const res = await fetch(url + "/artifacts", { method: "POST", headers: { "content-type": "application/json", "x-pilot-qa": "1" }, body: JSON.stringify(env) });
  assert.equal(res.status, 201);
});

test("remote server rejects tampered uploads with 422", async () => {
  const { url } = await startServer(p("srv-b"));
  const { envelope } = buildEnvelope({ bytes: Buffer.from("good"), filename: "g.txt" });
  envelope.payloadBase64 = Buffer.from("evil").toString("base64");
  const res = await fetch(url + "/artifacts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(envelope) });
  assert.equal(res.status, 422);
  assert.equal((await res.json()).code, "INVALID_SIGNATURE");
});

test("remote maxReads and expiry enforcement return exit 1 on fetch", async () => {
  const { url } = await startServer(p("srv-c"));
  const f = await makeFile("rb.txt", "remote burn");
  const d = await runJson(["drop", f, "--endpoint", url, "--max-reads", "1"]);
  assert.equal((await runCli(["fetch", d.report.url])).code, 0);
  const again = await runJson(["fetch", d.report.url]);
  assert.equal(again.code, 1);
  assert.equal(again.report.status, "NOT_FOUND");

  const e = await runJson(["drop", f, "--endpoint", url, "--ttl", "1"]);
  await sleep(1300);
  const ex = await runJson(["fetch", e.report.id, "--endpoint", url]);
  assert.equal(ex.code, 1);
  assert.equal(ex.report.status, "EXPIRED");
});

test("missing file, bad ttl, and unreachable endpoint are usage or runtime errors", async () => {
  assert.equal((await runCli(["drop", p("does-not-exist.txt"), "--store-dir", p("store-x")])).code, 2);
  const f = await makeFile("ok.txt", "ok");
  assert.equal((await runCli(["drop", f, "--ttl", "0", "--store-dir", p("store-x")])).code, 2);
  assert.equal((await runCli(["drop", f, "--max-reads", "1.5", "--store-dir", p("store-x")])).code, 2);
  const un = await runJson(["drop", f, "--endpoint", "http://127.0.0.1:9"]);
  assert.equal(un.code, 1);
  assert.equal(un.report.status, "NETWORK_ERROR");
  assert.equal((await runCli(["verify", p("nope.json")])).code, 2);
});

test("default local store honors TMPDIR", async () => {
  const td = p("tmpdir-default");
  const f = await makeFile("def.txt", "default store");
  const d = await runJson(["drop", f], { env: { TMPDIR: td } });
  assert.equal(d.code, 0);
  assert.equal(d.report.storeDir, path.join(td, "ephemeral-artifact-drop"));
  const g = await runCli(["fetch", d.report.id], { env: { TMPDIR: td } });
  assert.equal(g.stdout, "default store");
});
