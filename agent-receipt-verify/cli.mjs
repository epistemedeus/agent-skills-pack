#!/usr/bin/env node
// agent-receipt-verify: offline Ed25519 verification of delivery receipts against a /.well-known/jwks.json keyset.
import fs from "node:fs";
import { parseArgs } from "node:util";
import { VERSION, UsageError, parseKeySource, checkJwks, verifyReceipt, isCompactJws } from "./lib.mjs";

const HELP = `agent-receipt-verify ${VERSION}

Verify Ed25519 signed delivery receipts offline against any /.well-known/jwks.json keyset.

Usage:
  agent-receipt-verify verify --receipt <file|-> --jwks <jwks.json|url> [--payload <file>] [--now <iso>] [--json]
  agent-receipt-verify jwks-check <jwks.json|url> [--json]
  agent-receipt-verify --help
  agent-receipt-verify --version

Verify flags:
  --receipt <path>  Receipt file, or - for stdin. Accepts a compact EdDSA JWS, an Agent-Receipt-Oracle
                    response ({ jws, receipt, hashes }), a batch response ({ receipts, summary_jws }),
                    or a generic signed envelope ({ payload, signature } or signed object plus signature).
  --jwks <src>      Local jwks.json, cached JWKS JSON, a single JWK, an SPKI PEM public key, or an
                    http(s) URL such as https://host/.well-known/jwks.json (read-only GET).
  --payload <path>  Delivered payload file. Compared with payload_sha256, artifact_sha256, body_sha256,
                    or hashes.delivered_sha256 in the signed receipt (raw bytes or canonical JSON).
  --now <iso>       Clock for issued_at and expires_at checks. Default: current UTC time.
  --json            Print the structured result as JSON.

Exit codes:
  0  VALID: signature valid, key and kid match, receipt current
  1  INVALID: bad signature, tampered content, unknown or wrong kid, wrong key, or expired
  2  Usage or parse error
`;

const MAX_JWKS_BYTES = 1024 * 1024;

function readInput(path, what) {
  try { return path === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(path, "utf8"); }
  catch (e) { throw new UsageError("cannot read " + what + " " + path + ": " + e.code); }
}

function parseReceipt(text) {
  const t = text.trim();
  if (!t) throw new UsageError("receipt is empty");
  if (isCompactJws(t)) return t;
  if (/^[{"]/.test(t)) {
    let doc;
    try { doc = JSON.parse(t); } catch (e) { throw new UsageError("receipt is not valid JSON: " + e.message); }
    if (typeof doc === "string" && isCompactJws(doc)) return doc.trim();
    return doc;
  }
  throw new UsageError("receipt must be JSON or a compact JWS");
}

async function loadKeyText(src) {
  if (/^https?:\/\//i.test(src)) {
    let res;
    try {
      res = await fetch(src, { method: "GET", redirect: "follow", headers: { accept: "application/json" }, signal: AbortSignal.timeout(15000) });
    } catch (e) {
      throw new UsageError("cannot fetch " + src + ": " + (e.cause?.code ?? e.message));
    }
    if (!res.ok) throw new UsageError("fetch " + src + " returned HTTP " + res.status);
    const text = await res.text();
    if (Buffer.byteLength(text) > MAX_JWKS_BYTES) throw new UsageError("JWKS from " + src + " is larger than 1 MiB");
    return { text, source: src, transport: "http" };
  }
  try { return { text: fs.readFileSync(src, "utf8"), source: src, transport: "file" }; }
  catch (e) { throw new UsageError("cannot read key source " + src + ": " + e.code); }
}

function loadPayload(path) {
  let bytes;
  try { bytes = fs.readFileSync(path); } catch (e) { throw new UsageError("cannot read --payload " + path + ": " + e.code); }
  let json;
  try { json = JSON.parse(bytes.toString("utf8")); } catch { json = undefined; }
  return { bytes, json };
}

function parseNow(v) {
  if (v === undefined) return new Date();
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new UsageError("--now must be an ISO 8601 timestamp");
  return new Date(t);
}

function stripInternal(r) {
  const { receipt, ...rest } = r;
  if (rest.items) rest.items = rest.items.map(stripInternal);
  if (rest.summary) rest.summary = stripInternal(rest.summary);
  return rest;
}

function printVerify(r) {
  const lines = [r.verdict + (r.receiptId ? " " + r.receiptId : "") + " (" + r.format + ")"];
  for (const c of r.checks) lines.push("  " + (c.ok ? "ok  " : "FAIL") + " " + c.id + ": " + c.message);
  if (r.items) for (const [i, it] of r.items.entries()) {
    lines.push("  item " + i + ": " + it.verdict + (it.receiptId ? " " + it.receiptId : ""));
    for (const c of it.checks) lines.push("    " + (c.ok ? "ok  " : "FAIL") + " " + c.id + ": " + c.message);
  }
  if (r.summary) {
    lines.push("  summary: " + r.summary.verdict);
    for (const c of r.summary.checks) lines.push("    " + (c.ok ? "ok  " : "FAIL") + " " + c.id + ": " + c.message);
  }
  if (r.keyId) lines.push("  key: " + r.keyId);
  if (r.keySource) lines.push("  key source: " + r.keySource);
  if (r.receiptVerdict) lines.push("  receipt verdict: " + r.receiptVerdict);
  return lines.join("\n");
}

async function cmdVerify(args) {
  const { values } = parseArgs({ args, options: {
    receipt: { type: "string" }, jwks: { type: "string" }, payload: { type: "string" },
    now: { type: "string" }, json: { type: "boolean", default: false },
  }, strict: true, allowPositionals: false });
  if (!values.receipt) throw new UsageError("--receipt <file|-> is required");
  if (!values.jwks) throw new UsageError("--jwks <jwks.json|url> is required");
  const doc = parseReceipt(readInput(values.receipt, "--receipt"));
  const now = parseNow(values.now);
  const payload = values.payload ? loadPayload(values.payload) : null;
  const kt = await loadKeyText(values.jwks);
  const ks = parseKeySource(kt.text);
  const result = stripInternal(verifyReceipt(doc, ks, { payload, now }));
  result.keySource = kt.source;
  result.keyTransport = kt.transport;
  result.checkedAt = now.toISOString();
  process.stdout.write((values.json ? JSON.stringify(result, null, 2) : printVerify(result)) + "\n");
  return result.ok ? 0 : 1;
}

async function cmdJwksCheck(args) {
  const { values, positionals } = parseArgs({ args, options: { json: { type: "boolean", default: false } }, strict: true, allowPositionals: true });
  if (positionals.length !== 1) throw new UsageError("jwks-check needs exactly one <jwks.json|url>");
  const kt = await loadKeyText(positionals[0]);
  const result = checkJwks(kt.text, kt.source);
  result.keyTransport = kt.transport;
  if (values.json) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  else {
    const lines = [result.verdict + " " + kt.source + " (" + result.ed25519Count + " Ed25519 of " + result.keyCount + " keys)"];
    for (const c of result.checks) lines.push("  " + (c.ok ? "ok  " : "FAIL") + " " + c.id + ": " + c.message);
    process.stdout.write(lines.join("\n") + "\n");
  }
  return result.ok ? 0 : 1;
}

async function main(argv) {
  try {
    if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) { process.stdout.write(HELP); return 0; }
    if (argv.includes("--version") || argv.includes("-v")) { process.stdout.write(VERSION + "\n"); return 0; }
    const [cmd, ...rest] = argv;
    if (cmd === "verify") return await cmdVerify(rest);
    if (cmd === "jwks-check") return await cmdJwksCheck(rest);
    throw new UsageError("unknown command " + JSON.stringify(cmd) + ". Use verify, jwks-check, --help, or --version");
  } catch (e) {
    const msg = e.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? e.message : e.message;
    process.stderr.write("agent-receipt-verify: " + msg + "\n");
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
