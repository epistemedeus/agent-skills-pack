import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { signPayload, verifySignature, parseSignatureHeader } from "../lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "cli.mjs");
const FX = join(HERE, "fixtures");

function run(args, opts = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", ...opts });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
const rules = (json) => [...new Set(JSON.parse(json).findings.map((f) => f.rule))].sort();

test("clean handler with raw body, constructEvent, event.id store, integer math exits 0", () => {
  const r = run(["scan", join(FX, "clean.mjs"), "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  assert.equal(j.handlersFound, 1);
  assert.deepEqual(j.findings, []);
});

test("vulnerable handler exits 1 with exact rule IDs", () => {
  const r = run(["scan", join(FX, "vulnerable.mjs"), "--json"]);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.deepEqual(rules(r.stdout), ["WH-IDEM-001", "WH-MATH-001", "WH-MATH-002", "WH-RAW-001"]);
  const raw = JSON.parse(r.stdout).findings.filter((f) => f.rule === "WH-RAW-001");
  assert.equal(raw.length, 2); // global express.json() and JSON.stringify(req.body)
});

test("=== / !== HMAC comparison flags WH-SIG-002", () => {
  const r = run(["scan", join(FX, "eq-compare.cjs"), "--json"]);
  assert.equal(r.code, 1);
  assert.deepEqual(rules(r.stdout), ["WH-SIG-002"]);
});

test("Python == HMAC comparison flags WH-SIG-002", () => {
  const r = run(["scan", join(FX, "py-compare.py"), "--json"]);
  assert.equal(r.code, 1);
  assert.ok(rules(r.stdout).includes("WH-SIG-002"), r.stdout);
});

test("Python handler without verification flags WH-SIG-001 and WH-IDEM-001", () => {
  const r = run(["scan", join(FX, "nosig.py"), "--json"]);
  assert.equal(r.code, 1);
  assert.deepEqual(rules(r.stdout), ["WH-IDEM-001", "WH-SIG-001"]);
});

test("Math.round conversion avoids WH-MATH-001 but unguarded /100 flags WH-MATH-002", () => {
  const r = run(["scan", join(FX, "rounded-jpy.js"), "--json"]);
  assert.equal(r.code, 1);
  assert.deepEqual(rules(r.stdout), ["WH-MATH-002"]);
});

test("directory scan aggregates handlers and ignores non-webhook files", () => {
  const r = run(["scan", FX, "--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(j.filesScanned, 7);
  assert.equal(j.handlersFound, 6);
  assert.ok(!j.findings.some((f) => f.file === "other.js"));
});

const SECRET = "whsec_test_secret_0123456789";
const PAYLOAD = '{"id":"evt_123","object":"event","type":"checkout.session.completed","data":{"object":{"amount_total":2500,"currency":"usd"}}}';
const T = 1798100000;

function payloadFile(content = PAYLOAD) {
  const dir = mkdtempSync(join(tmpdir(), "swa-"));
  const p = join(dir, "payload.json");
  writeFileSync(p, content);
  return p;
}

test("verify-sig accepts a valid t=,v1= signature", () => {
  const header = signPayload(PAYLOAD, SECRET, T);
  assert.match(header, /^t=\d+,v1=[0-9a-f]{64}$/);
  const r = run(["verify-sig", "--payload", payloadFile(), "--header", header, "--secret", SECRET, "--now", String(T + 10), "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.valid, true);
  assert.equal(j.ageSeconds, 10);
  assert.equal(j.toleranceSeconds, 300);
});

test("verify-sig rejects a tampered payload", () => {
  const header = signPayload(PAYLOAD, SECRET, T);
  const r = run(["verify-sig", "--payload", payloadFile(PAYLOAD.replace("2500", "9900")), "--header", header, "--secret", SECRET, "--now", String(T)]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /INVALID/);
});

test("verify-sig rejects a wrong secret and accepts rotated multi-v1 headers", () => {
  const header = signPayload(PAYLOAD, SECRET, T);
  assert.equal(verifySignature({ payload: PAYLOAD, header, secret: "whsec_other", now: T }).valid, false);
  const good = header.split("v1=")[1];
  const rotated = "t=" + T + ",v1=" + "0".repeat(64) + ",v1=" + good + ",v0=deadbeef";
  assert.equal(parseSignatureHeader(rotated).v1.length, 2);
  assert.equal(verifySignature({ payload: PAYLOAD, header: rotated, secret: SECRET, now: T }).valid, true);
});

test("verify-sig rejects an expired timestamp beyond tolerance", () => {
  const header = signPayload(PAYLOAD, SECRET, T);
  const r = run(["verify-sig", "--payload", payloadFile(), "--header", header, "--secret", SECRET, "--now", String(T + 301), "--json"]);
  assert.equal(r.code, 1);
  assert.match(JSON.parse(r.stdout).reason, /tolerance/);
  const edge = run(["verify-sig", "--payload", payloadFile(), "--header", header, "--secret", SECRET, "--now", String(T + 300)]);
  assert.equal(edge.code, 0);
  const custom = run(["verify-sig", "--payload", payloadFile(), "--header", header, "--secret", SECRET, "--now", String(T + 20), "--tolerance", "10"]);
  assert.equal(custom.code, 1);
});

test("verify-sig matches a known Stripe-style HMAC vector computed independently", async () => {
  const { createHmac } = await import("node:crypto");
  const mac = createHmac("sha256", SECRET).update(T + "." + PAYLOAD).digest("hex");
  const r = run(["verify-sig", "--payload", payloadFile(), "--header", "t=" + T + ",v1=" + mac, "--secret", SECRET, "--now", String(T)]);
  assert.equal(r.code, 0);
});

test("CLI --help, --version, text output, and usage errors", () => {
  const help = run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /verify-sig/);
  assert.match(help.stdout, /WH-MATH-002/);
  assert.equal(run(["--version"]).stdout.trim(), "1.0.0");
  const text = run(["scan", join(FX, "clean.mjs")]);
  assert.equal(text.code, 0);
  assert.match(text.stdout, /PASS/);
  assert.equal(run([]).code, 0);
  assert.equal(run(["bogus"]).code, 2);
  assert.equal(run(["scan"]).code, 2);
  assert.equal(run(["scan", join(FX, "missing.mjs")]).code, 2);
  assert.equal(run(["scan", FX, "--nope"]).code, 2);
  assert.equal(run(["verify-sig", "--payload", payloadFile()]).code, 2);
  assert.equal(run(["verify-sig", "--payload", "/no/such/file", "--header", "t=1,v1=aa", "--secret", SECRET]).code, 2);
  assert.equal(run(["verify-sig", "--payload", payloadFile(), "--header", "t=1,v1=aa", "--secret", SECRET, "--tolerance", "abc"]).code, 2);
});

test("verify-sig reads the secret from STRIPE_WEBHOOK_SECRET", () => {
  const header = signPayload(PAYLOAD, SECRET, T);
  const r = run(["verify-sig", "--payload", payloadFile(), "--header", header, "--now", String(T)], {
    env: { ...process.env, STRIPE_WEBHOOK_SECRET: SECRET },
  });
  assert.equal(r.code, 0, r.stderr);
});
