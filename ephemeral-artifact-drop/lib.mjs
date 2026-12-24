// ephemeral-artifact-drop library. Node 22 built-ins only.
// Ed25519-signed ephemeral agent artifact envelopes: build, sign, verify, store, serve.

import crypto from "node:crypto";
import http from "node:http";
import { mkdir, readFile, writeFile, rm, rename } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

export const VERSION = "1.0.0";
export const TOOL = "ephemeral-artifact-drop";
export const ENVELOPE_VERSION = "1";
export const DEFAULT_TTL_SECONDS = 3600;
export const MAX_BODY_BYTES = 64 * 1024 * 1024;
export const QA_HEADER = "x-pilot-qa";

export class UsageError extends Error {}
export class DropError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

export function defaultStoreDir() {
  return path.join(os.tmpdir(), TOOL);
}

// ---------- canonical JSON ----------

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
}

export const SIGNED_FIELDS = [
  "version", "id", "filename", "contentType", "sizeBytes", "sha256",
  "createdAt", "expiresAt", "maxReads", "keyId", "publicKeyPem", "payloadBase64",
];

export function signingPayload(env) {
  const out = {};
  for (const f of SIGNED_FIELDS) out[f] = env[f] === undefined ? null : env[f];
  return Buffer.from(canonicalJson(out), "utf8");
}

// ---------- keys ----------

export function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function keyIdOf(publicKey) {
  const der = publicKey.export({ type: "spki", format: "der" });
  return sha256Hex(der).slice(0, 16);
}

export function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    publicKey,
    privateKey,
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    keyId: keyIdOf(publicKey),
  };
}

export async function writeKeyPair(outDir) {
  const kp = generateKeyPair();
  await mkdir(outDir, { recursive: true });
  const privateKeyPath = path.join(outDir, "private.pem");
  const publicKeyPath = path.join(outDir, "public.pem");
  await writeFile(privateKeyPath, kp.privateKeyPem, { mode: 0o600 });
  await writeFile(publicKeyPath, kp.publicKeyPem, { mode: 0o644 });
  return { keyId: kp.keyId, privateKeyPath, publicKeyPath, publicKeyPem: kp.publicKeyPem };
}

export function loadPrivateKey(pem, label = "private key") {
  let key;
  try { key = crypto.createPrivateKey(pem); } catch (e) { throw new UsageError(label + " is not a readable PEM key: " + e.message); }
  if (key.asymmetricKeyType !== "ed25519") throw new UsageError(label + " must be an Ed25519 key, got " + key.asymmetricKeyType);
  return key;
}

export function loadPublicKey(pem, label = "public key") {
  let key;
  try {
    if (/PRIVATE KEY/.test(pem)) key = crypto.createPublicKey(crypto.createPrivateKey(pem));
    else key = crypto.createPublicKey(pem);
  } catch (e) { throw new UsageError(label + " is not a readable PEM key: " + e.message); }
  if (key.asymmetricKeyType !== "ed25519") throw new UsageError(label + " must be an Ed25519 key, got " + key.asymmetricKeyType);
  return key;
}

// ---------- envelope ----------

const MIME = {
  ".json": "application/json", ".txt": "text/plain", ".md": "text/markdown", ".html": "text/html",
  ".csv": "text/csv", ".xml": "application/xml", ".yaml": "application/yaml", ".yml": "application/yaml",
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".svg": "image/svg+xml", ".zip": "application/zip", ".gz": "application/gzip",
  ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm",
};

export function guessContentType(filename) {
  return MIME[path.extname(filename || "").toLowerCase()] || "application/octet-stream";
}

export function buildEnvelope({ bytes, filename, contentType, ttlSeconds = DEFAULT_TTL_SECONDS, maxReads = null, privateKey, now = Date.now() }) {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) throw new UsageError("--ttl must be a positive number of seconds");
  if (maxReads !== null && (!Number.isInteger(maxReads) || maxReads < 1)) throw new UsageError("--max-reads must be a positive integer");
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  let priv = privateKey;
  let ephemeral = false;
  if (!priv) { priv = generateKeyPair().privateKey; ephemeral = true; }
  const pub = crypto.createPublicKey(priv);
  const created = new Date(now);
  const expires = new Date(now + Math.round(ttlSeconds * 1000));
  const env = {
    version: ENVELOPE_VERSION,
    id: crypto.randomBytes(16).toString("hex"),
    filename: filename || "artifact",
    contentType: contentType || guessContentType(filename),
    sizeBytes: buf.length,
    sha256: sha256Hex(buf),
    createdAt: created.toISOString(),
    expiresAt: expires.toISOString(),
    maxReads: maxReads,
    keyId: keyIdOf(pub),
    publicKeyPem: pub.export({ type: "spki", format: "pem" }).toString(),
    payloadBase64: buf.toString("base64"),
  };
  env.signatureBase64 = crypto.sign(null, signingPayload(env), priv).toString("base64");
  return { envelope: env, ephemeral };
}

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;

export function checkEnvelopeShape(env) {
  const problems = [];
  if (!env || typeof env !== "object" || Array.isArray(env)) return ["envelope is not a JSON object"];
  if (env.version !== ENVELOPE_VERSION) problems.push("version must be \"1\"");
  if (typeof env.id !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(env.id)) problems.push("id must be 8 to 128 chars of [A-Za-z0-9_-]");
  for (const f of ["filename", "contentType", "createdAt", "expiresAt", "keyId", "publicKeyPem", "payloadBase64", "signatureBase64", "sha256"]) {
    if (typeof env[f] !== "string") problems.push(f + " must be a string");
  }
  if (!Number.isInteger(env.sizeBytes) || env.sizeBytes < 0) problems.push("sizeBytes must be a non-negative integer");
  if (env.maxReads !== null && env.maxReads !== undefined && (!Number.isInteger(env.maxReads) || env.maxReads < 1)) problems.push("maxReads must be null or a positive integer");
  if (typeof env.sha256 === "string" && !/^[0-9a-f]{64}$/.test(env.sha256)) problems.push("sha256 must be 64 lowercase hex chars");
  if (typeof env.payloadBase64 === "string" && !B64.test(env.payloadBase64)) problems.push("payloadBase64 is not valid base64");
  if (typeof env.createdAt === "string" && Number.isNaN(Date.parse(env.createdAt))) problems.push("createdAt is not an ISO timestamp");
  if (typeof env.expiresAt === "string" && Number.isNaN(Date.parse(env.expiresAt))) problems.push("expiresAt is not an ISO timestamp");
  return problems;
}

// Verify signature, digest, optional pinned key, optional external payload, and expiry.
export function verifyEnvelope(env, { publicKeyPem = null, payloadBytes = null, ignoreExpiry = false, now = Date.now() } = {}) {
  const checks = [];
  const add = (id, ok, detail) => checks.push({ id, ok, detail });
  const shape = checkEnvelopeShape(env);
  add("ENV-SHAPE", shape.length === 0, shape.length ? shape.join("; ") : "envelope fields are well formed");
  const result = { valid: false, status: "INVALID", pinnedKey: Boolean(publicKeyPem), checks };
  if (shape.length) { result.reason = shape.join("; "); return result; }

  let embeddedPub = null;
  try {
    embeddedPub = crypto.createPublicKey(env.publicKeyPem);
    if (embeddedPub.asymmetricKeyType !== "ed25519") embeddedPub = null;
  } catch { embeddedPub = null; }
  add("ENV-PUBKEY", Boolean(embeddedPub), embeddedPub ? "embedded publicKeyPem is an Ed25519 key" : "embedded publicKeyPem is not an Ed25519 key");

  let keyIdOk = false;
  if (embeddedPub) {
    keyIdOk = keyIdOf(embeddedPub) === env.keyId;
    add("ENV-KEYID", keyIdOk, keyIdOk ? "keyId matches sha256(publicKeyDer)[0..16]" : "keyId does not match embedded publicKeyPem");
  }

  let verifyKey = embeddedPub;
  let pinOk = true;
  if (publicKeyPem) {
    const pinned = loadPublicKey(publicKeyPem, "--pubkey");
    verifyKey = pinned;
    const pinnedId = keyIdOf(pinned);
    pinOk = pinnedId === env.keyId;
    add("ENV-PINNED-KEY", pinOk, pinOk ? "envelope keyId " + env.keyId + " matches pinned key" : "envelope keyId " + env.keyId + " differs from pinned key " + pinnedId);
  }

  let sigOk = false;
  if (verifyKey) {
    try { sigOk = crypto.verify(null, signingPayload(env), verifyKey, Buffer.from(env.signatureBase64, "base64")); } catch { sigOk = false; }
  }
  add("ENV-SIGNATURE", sigOk, sigOk ? "Ed25519 signature is valid" : "Ed25519 signature is invalid");

  const bytes = Buffer.from(env.payloadBase64, "base64");
  const digest = sha256Hex(bytes);
  const hashOk = digest === env.sha256;
  add("ENV-SHA256", hashOk, hashOk ? "payload sha256 matches " + digest : "payload sha256 " + digest + " differs from envelope " + env.sha256);
  const sizeOk = bytes.length === env.sizeBytes;
  add("ENV-SIZE", sizeOk, sizeOk ? "payload size " + bytes.length + " bytes matches" : "payload size " + bytes.length + " differs from sizeBytes " + env.sizeBytes);

  let extOk = true;
  if (payloadBytes !== null) {
    const ext = Buffer.isBuffer(payloadBytes) ? payloadBytes : Buffer.from(payloadBytes);
    extOk = sha256Hex(ext) === env.sha256 && ext.equals(bytes);
    add("ENV-PAYLOAD-FILE", extOk, extOk ? "external payload file matches the signed payload" : "external payload file differs from the signed payload");
  }

  const expired = Date.parse(env.expiresAt) <= now;
  const expOk = ignoreExpiry || !expired;
  add("ENV-EXPIRY", expOk, expired ? (ignoreExpiry ? "expired at " + env.expiresAt + " (ignored)" : "expired at " + env.expiresAt) : "valid until " + env.expiresAt);

  const cryptoOk = Boolean(embeddedPub) && keyIdOk && pinOk && sigOk && hashOk && sizeOk && extOk;
  result.valid = cryptoOk && expOk;
  if (result.valid) result.status = "VALID";
  else if (!cryptoOk) result.status = !sigOk ? "INVALID_SIGNATURE" : !pinOk ? "WRONG_KEY" : (!hashOk || !sizeOk || !extOk) ? "HASH_MISMATCH" : "INVALID";
  else result.status = "EXPIRED";
  result.reason = checks.filter((c) => !c.ok).map((c) => c.id + ": " + c.detail).join("; ") || "all checks passed";
  result.id = env.id;
  result.keyId = env.keyId;
  result.sha256 = env.sha256;
  result.sizeBytes = env.sizeBytes;
  result.expiresAt = env.expiresAt;
  result.expired = expired;
  result.bytes = bytes;
  return result;
}

// ---------- local store ----------

const ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

function assertId(id) {
  if (typeof id !== "string" || !ID_RE.test(id)) throw new UsageError("artifact id must be 8 to 128 chars of [A-Za-z0-9_-]");
  return id;
}

const envelopePath = (dir, id) => path.join(dir, id + ".json");
const readsPath = (dir, id) => path.join(dir, id + ".reads");

async function readJsonSafe(p) {
  try { return JSON.parse(await readFile(p, "utf8")); } catch (e) { if (e.code === "ENOENT") return undefined; throw e; }
}

async function purge(dir, id) {
  await rm(envelopePath(dir, id), { force: true });
  await rm(readsPath(dir, id), { force: true });
}

async function writeAtomic(p, data) {
  const tmp = p + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
  await writeFile(tmp, data);
  await rename(tmp, p);
}

export async function storeLocal(env, dir = defaultStoreDir()) {
  const v = verifyEnvelope(env);
  if (!v.valid) throw new DropError(v.status, "envelope failed verification: " + v.reason);
  await mkdir(dir, { recursive: true });
  const p = envelopePath(dir, env.id);
  await writeAtomic(p, JSON.stringify(env, null, 2) + "\n");
  return { id: env.id, path: p, storeDir: dir };
}

// Retrieve with TTL and maxReads enforcement. Counts one read on success.
export async function retrieveLocal(id, dir = defaultStoreDir(), now = Date.now()) {
  assertId(id);
  const env = await readJsonSafe(envelopePath(dir, id));
  if (env === undefined) throw new DropError("NOT_FOUND", "artifact " + id + " not found in " + dir);
  if (Date.parse(env.expiresAt) <= now) {
    await purge(dir, id);
    throw new DropError("EXPIRED", "artifact " + id + " expired at " + env.expiresAt);
  }
  let reads = 0;
  const r = await readJsonSafe(readsPath(dir, id));
  if (r && Number.isInteger(r.reads)) reads = r.reads;
  if (Number.isInteger(env.maxReads) && reads >= env.maxReads) {
    await purge(dir, id);
    throw new DropError("READS_EXHAUSTED", "artifact " + id + " reached maxReads " + env.maxReads);
  }
  reads += 1;
  let remainingReads = null;
  if (Number.isInteger(env.maxReads)) {
    remainingReads = env.maxReads - reads;
    if (remainingReads <= 0) await purge(dir, id);
    else await writeAtomic(readsPath(dir, id), JSON.stringify({ reads }));
  }
  return { envelope: env, reads, remainingReads, purged: Number.isInteger(env.maxReads) && remainingReads <= 0 };
}

// ---------- remote ----------

function normalizeEndpoint(endpoint) {
  let u;
  try { u = new URL(endpoint); } catch { throw new UsageError("--endpoint must be an http or https URL"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new UsageError("--endpoint must be an http or https URL");
  return u.href.replace(/\/+$/, "");
}

export function artifactUrl(endpoint, id) {
  const base = normalizeEndpoint(endpoint);
  return base.endsWith("/artifacts") ? base + "/" + id : base + "/artifacts/" + id;
}

async function httpJson(url, init = {}) {
  let res;
  try {
    res = await fetch(url, { ...init, headers: { [QA_HEADER]: "1", accept: "application/json", ...(init.headers || {}) }, signal: AbortSignal.timeout(init.timeoutMs || 30000) });
  } catch (e) {
    throw new DropError("NETWORK_ERROR", "request to " + url + " failed: " + (e.cause?.code || e.message));
  }
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { status: res.status, body, text };
}

export async function uploadRemote(env, endpoint) {
  const v = verifyEnvelope(env);
  if (!v.valid) throw new DropError(v.status, "envelope failed verification: " + v.reason);
  const base = normalizeEndpoint(endpoint);
  const url = base.endsWith("/artifacts") ? base : base + "/artifacts";
  const r = await httpJson(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(env) });
  if (r.status < 200 || r.status >= 300) {
    throw new DropError("UPLOAD_REJECTED", "drop server answered HTTP " + r.status + (r.body?.error ? ": " + r.body.error : ""));
  }
  return {
    id: env.id,
    url: r.body?.url || artifactUrl(base, env.id),
    sha256: env.sha256, keyId: env.keyId, expiresAt: env.expiresAt, signatureBase64: env.signatureBase64,
  };
}

export async function fetchRemote(url) {
  const r = await httpJson(url, { method: "GET" });
  if (r.status === 200 && r.body) return { envelope: r.body.envelope || r.body, reads: r.body.reads ?? null, remainingReads: r.body.remainingReads ?? null };
  const code = r.body?.code || (r.status === 404 ? "NOT_FOUND" : r.status === 410 ? "EXPIRED" : "HTTP_" + r.status);
  throw new DropError(code, "drop server answered HTTP " + r.status + (r.body?.error ? ": " + r.body.error : ""));
}

// ---------- server ----------

export function createDropServer({ storeDir = defaultStoreDir() } = {}) {
  const send = (res, status, obj) => {
    const body = JSON.stringify(obj, null, 2) + "\n";
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  };
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      const p = url.pathname.replace(/\/+$/, "") || "/";
      if (req.method === "GET" && p === "/healthz") return send(res, 200, { ok: true, tool: TOOL, version: VERSION });
      if (req.method === "POST" && p === "/artifacts") {
        const chunks = [];
        let size = 0;
        for await (const c of req) {
          size += c.length;
          if (size > MAX_BODY_BYTES) return send(res, 413, { error: "body too large", code: "TOO_LARGE" });
          chunks.push(c);
        }
        let env;
        try { env = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return send(res, 400, { error: "body is not JSON", code: "BAD_JSON" }); }
        const v = verifyEnvelope(env);
        if (!v.valid) return send(res, v.status === "EXPIRED" ? 410 : 422, { error: v.reason, code: v.status });
        const stored = await storeLocal(env, storeDir);
        const host = req.headers.host || "127.0.0.1";
        return send(res, 201, {
          id: env.id, url: "http://" + host + "/artifacts/" + env.id, sha256: env.sha256, keyId: env.keyId,
          expiresAt: env.expiresAt, maxReads: env.maxReads, signatureBase64: env.signatureBase64, stored: path.basename(stored.path),
        });
      }
      const m = p.match(/^\/artifacts\/([^/]+)$/);
      if (req.method === "GET" && m) {
        const id = decodeURIComponent(m[1]);
        if (!ID_RE.test(id)) return send(res, 400, { error: "bad artifact id", code: "BAD_ID" });
        try {
          const got = await retrieveLocal(id, storeDir);
          return send(res, 200, { envelope: got.envelope, reads: got.reads, remainingReads: got.remainingReads, purged: got.purged });
        } catch (e) {
          if (e instanceof DropError) {
            const status = e.code === "NOT_FOUND" ? 404 : e.code === "EXPIRED" || e.code === "READS_EXHAUSTED" ? 410 : 400;
            return send(res, status, { error: e.message, code: e.code });
          }
          throw e;
        }
      }
      return send(res, 404, { error: "no route for " + req.method + " " + p, code: "NO_ROUTE" });
    } catch (e) {
      return send(res, 500, { error: String(e && e.message || e), code: "SERVER_ERROR" });
    }
  });
}

export async function startDropServer({ port = 8787, host = "127.0.0.1", storeDir = defaultStoreDir() } = {}) {
  await mkdir(storeDir, { recursive: true });
  const server = createDropServer({ storeDir });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, resolve); });
  return { server, port: server.address().port, host, storeDir };
}

export async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks);
}

