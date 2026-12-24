#!/usr/bin/env node
// receipt-oracle-verify: offline Ed25519 verification of Agent-Receipt-Oracle and generic signed receipts.
import fs from "node:fs";
import { parseArgs } from "node:util";
import { VERSION, UsageError, loadPublicKey, loadPrivateKey, verifyReceipt, signPayload, signOracleJws, canonicalSha256 } from "./lib.mjs";

const HELP = `receipt-oracle-verify ${VERSION}

Verify Ed25519 signed Agent-Receipt-Oracle delivery receipts and generic signed receipt envelopes, fully offline.

Usage:
  receipt-oracle-verify verify --receipt <receipt.json> [--pubkey <key>] [--payload <file>] [--now <iso>] [--json]
  receipt-oracle-verify sign --payload <file.json> --privkey <key.pem|jwk.json> [--out <receipt.json>] [--format generic|oracle] [--kid <id>] [--expires-at <iso>]
  receipt-oracle-verify --help
  receipt-oracle-verify --version

Verify flags:
  --receipt <path>    Receipt file: Agent-Receipt-Oracle response ({ jws, receipt, hashes }), batch response
                      ({ receipts, summary_jws }), a bare compact JWS, or a generic envelope
                      ({ payload, signature } or the signed object plus "signature"). Use - for stdin.
  --pubkey <path|key> Public key file, or the key itself: SPKI PEM, JWK JSON, JWKS JSON, raw 32-byte
                      base64 or base64url, or 64-char hex.
  --payload <path>    Delivered payload file. Compared with payload_sha256, artifact_sha256, body_sha256,
                      or hashes.delivered_sha256 in the signed receipt (raw bytes or canonical JSON).
  --now <iso>         Time used for issued_at and expires_at checks. Default: current UTC time.
  --json              Print the structured result as JSON.

Exit codes:
  0  VALID: signature valid and payload intact
  1  INVALID: verification failed, tampered, wrong key, or expired
  2  Usage or parse error
`;

function readInput(path, what) {
  try {
    return path === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(path, "utf8");
  } catch (e) {
    throw new UsageError("cannot read " + what + " " + path + ": " + e.code);
  }
}

function parseReceipt(text) {
  const t = text.trim();
  if (!t) throw new UsageError("receipt is empty");
  if (t.startsWith("{") || t.startsWith("[") || t.startsWith("\"")) {
    try { return JSON.parse(t); } catch (e) { throw new UsageError("receipt is not valid JSON: " + e.message); }
  }
  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(t)) return t;
  throw new UsageError("receipt must be JSON or a compact JWS");
}

function readKey(spec) {
  if (fs.existsSync(spec) && fs.statSync(spec).isFile()) return fs.readFileSync(spec, "utf8");
  return spec;
}

function claimedKid(doc) {
  if (typeof doc === "string") doc = { jws: doc };
  if (!doc || typeof doc !== "object") return null;
  const jws = doc.jws ?? doc.summary_jws ?? (Array.isArray(doc.receipts) && doc.receipts[0] && doc.receipts[0].jws);
  if (typeof jws === "string") {
    try { return JSON.parse(Buffer.from(jws.split(".")[0], "base64url").toString("utf8")).kid ?? null; } catch { return null; }
  }
  const inner = doc.payload ?? doc.receipt ?? doc;
  return (inner && (inner.kid ?? inner.key_id)) ?? doc.kid ?? doc.key_id ?? null;
}

function loadPayload(path) {
  let bytes;
  try { bytes = fs.readFileSync(path); } catch (e) { throw new UsageError("cannot read --payload " + path + ": " + e.code); }
  let json;
  try { json = JSON.parse(bytes.toString("utf8")); } catch { json = undefined; }
  return { bytes, json };
}

function printHuman(r) {
  const lines = [r.verdict + (r.receiptId ? " " + r.receiptId : "") + " (" + r.format + ")"];
  for (const c of r.checks) lines.push("  " + (c.ok ? "ok  " : "FAIL") + " " + c.id + ": " + c.message);
  if (r.items) for (const [i, it] of r.items.entries()) {
    lines.push("  item " + i + ": " + it.verdict + (it.receiptId ? " " + it.receiptId : ""));
    for (const c of it.checks) if (!c.ok) lines.push("    FAIL " + c.id + ": " + c.message);
  }
  if (r.summary) {
    lines.push("  summary: " + r.summary.verdict);
    for (const c of r.summary.checks) lines.push("    " + (c.ok ? "ok  " : "FAIL") + " " + c.id + ": " + c.message);
  }
  if (r.keyId) lines.push("  key: " + r.keyId);
  if (r.receiptVerdict) lines.push("  oracle verdict: " + r.receiptVerdict);
  return lines.join("\n");
}

function stripInternal(r) {
  const { receipt, ...rest } = r;
  if (rest.items) rest.items = rest.items.map(stripInternal);
  if (rest.summary) rest.summary = stripInternal(rest.summary);
  return rest;
}

function cmdVerify(args) {
  const { values } = parseArgs({ args, options: {
    receipt: { type: "string" }, pubkey: { type: "string" }, payload: { type: "string" },
    now: { type: "string" }, json: { type: "boolean", default: false },
  }, strict: true, allowPositionals: false });
  if (!values.receipt) throw new UsageError("--receipt <receipt.json> is required");
  const doc = parseReceipt(readInput(values.receipt, "--receipt"));
  let now = new Date();
  if (values.now !== undefined) {
    const t = Date.parse(values.now);
    if (Number.isNaN(t)) throw new UsageError("--now must be an ISO 8601 timestamp");
    now = new Date(t);
  }
  const pub = values.pubkey ? loadPublicKey(readKey(values.pubkey), claimedKid(doc)) : null;
  const payload = values.payload ? loadPayload(values.payload) : null;

  let result;
  if (doc && typeof doc === "object" && Array.isArray(doc.receipts) && typeof doc.summary_jws === "string") {
    const items = doc.receipts.map((r) => verifyReceipt(r, pub, { now }));
    const summary = verifyReceipt(doc.summary_jws, pub, { now });
    if (summary.receipt && doc.summary !== undefined) {
      const same = canonicalSha256(doc.summary) === canonicalSha256(summary.receipt);
      summary.checks.push({ id: "summary_matches_jws", ok: same, message: same ? "attached summary equals the signed summary" : "attached summary differs from the signed summary" });
    }
    if (summary.receipt && Array.isArray(summary.receipt.receipt_sha256s)) {
      const got = items.map((it) => (it.receipt ? canonicalSha256(it.receipt) : null));
      const same = JSON.stringify(got) === JSON.stringify(summary.receipt.receipt_sha256s);
      summary.checks.push({ id: "summary_receipt_sha256s", ok: same, message: same ? "summary receipt_sha256s match the batch receipts" : "summary receipt_sha256s do not match the batch receipts" });
    }
    summary.ok = summary.checks.every((c) => c.ok);
    summary.verdict = summary.ok ? "VALID" : "INVALID";
    const ok = items.every((it) => it.ok) && summary.ok;
    result = { ok, verdict: ok ? "VALID" : "INVALID", format: "oracle-batch", checks: [{ id: "batch", ok, message: items.filter((it) => it.ok).length + " of " + items.length + " batch receipts valid; summary " + summary.verdict }], items, summary, receiptId: doc.batch_id ?? null, keyId: summary.keyId, issuedAt: summary.issuedAt };
  } else {
    result = verifyReceipt(doc, pub, { payload, now });
  }
  result.checkedAt = now.toISOString();
  const out = stripInternal(result);
  process.stdout.write((values.json ? JSON.stringify(out, null, 2) : printHuman(out)) + "\n");
  return result.ok ? 0 : 1;
}

function cmdSign(args) {
  const { values } = parseArgs({ args, options: {
    payload: { type: "string" }, privkey: { type: "string" }, out: { type: "string" },
    format: { type: "string", default: "generic" }, kid: { type: "string" },
    "issued-at": { type: "string" }, "expires-at": { type: "string" }, json: { type: "boolean", default: false },
  }, strict: true, allowPositionals: false });
  if (!values.payload) throw new UsageError("--payload <file.json> is required");
  if (!values.privkey) throw new UsageError("--privkey <key.pem> is required");
  if (!["generic", "oracle"].includes(values.format)) throw new UsageError("--format must be generic or oracle");
  let payload;
  try { payload = JSON.parse(readInput(values.payload, "--payload")); } catch (e) {
    if (e instanceof UsageError) throw e;
    throw new UsageError("--payload is not valid JSON: " + e.message);
  }
  const key = loadPrivateKey(readKey(values.privkey));
  let envelope;
  if (values.format === "oracle") {
    const receipt = { ...payload };
    if (values["issued-at"] && receipt.issued_at === undefined) receipt.issued_at = values["issued-at"];
    if (values["expires-at"] && receipt.expires_at === undefined) receipt.expires_at = values["expires-at"];
    envelope = { receipt_id: receipt.receipt_id ?? null, jws: signOracleJws(receipt, key, { keyId: values.kid ?? null }), receipt };
  } else {
    envelope = signPayload(payload, key, { keyId: values.kid ?? null, issuedAt: values["issued-at"] ?? null, expiresAt: values["expires-at"] ?? null });
  }
  const text = JSON.stringify(envelope, null, 2) + "\n";
  if (values.out) fs.writeFileSync(values.out, text);
  else process.stdout.write(text);
  if (values.out && !values.json) process.stderr.write("wrote " + values.out + "\n");
  return 0;
}

function main(argv) {
  try {
    if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) { process.stdout.write(HELP); return 0; }
    if (argv.includes("--version") || argv.includes("-v")) { process.stdout.write(VERSION + "\n"); return 0; }
    const [cmd, ...rest] = argv;
    if (cmd === "verify") return cmdVerify(rest);
    if (cmd === "sign") return cmdSign(rest);
    throw new UsageError("unknown command " + JSON.stringify(cmd) + ". Use verify, sign, --help, or --version");
  } catch (e) {
    process.stderr.write("receipt-oracle-verify: " + e.message + "\n");
    return 2;
  }
}

process.exitCode = main(process.argv.slice(2));
