// receipt-oracle-verify core. Node 22 built-ins only.
import crypto from "node:crypto";

export const VERSION = "1.0.0";
export const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export class UsageError extends Error {}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Deterministic JSON: keys sorted, arrays in order, undefined dropped. Matches Agent-Receipt-Oracle canonicalJson. */
export function canonicalJson(value) {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((v) => canonicalJson(v)).join(",") + "]";
  if (typeof value.toJSON === "function") return canonicalJson(value.toJSON());
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
}

export const sha256Hex = (data) => crypto.createHash("sha256").update(data).digest("hex");
export const canonicalSha256 = (value) => sha256Hex(canonicalJson(value === undefined ? null : value));

/** RFC 7638 thumbprint for an OKP JWK, base64url. */
export function jwkThumbprint(jwk) {
  return crypto.createHash("sha256").update(canonicalJson({ crv: jwk.crv, kty: jwk.kty, x: jwk.x })).digest("base64url");
}

/** Decode base64, base64url, or hex into bytes. Returns null when the text is none of these. */
export function decodeBytes(text, { hexLen, rawLen } = {}) {
  const s = String(text).trim();
  if (/^[0-9a-fA-F]+$/.test(s) && s.length % 2 === 0 && (!hexLen || s.length === hexLen)) {
    return { bytes: Buffer.from(s, "hex"), encoding: "hex" };
  }
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(s) || /^[A-Za-z0-9_-]+$/.test(s)) {
    const bytes = Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    if (!rawLen || bytes.length === rawLen) {
      return { bytes, encoding: /[-_]/.test(s) ? "base64url" : "base64" };
    }
  }
  return null;
}

function rawToPublicKey(raw) {
  if (raw.length !== 32) throw new UsageError("raw Ed25519 public key must be 32 bytes, got " + raw.length);
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: "der", type: "spki" });
}

function jwkToPublicKey(jwk) {
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string") {
    throw new UsageError("JWK must be OKP Ed25519 (kty OKP, crv Ed25519, x)");
  }
  const key = crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" });
  return { key, kid: typeof jwk.kid === "string" ? jwk.kid : null, thumbprintKid: "aro-" + jwkThumbprint(jwk).slice(0, 16) };
}

/**
 * Load a public key from text: SPKI PEM, JWK JSON, JWKS JSON ({keys:[...]}), raw 32-byte base64/base64url, or 64-char hex.
 * preferKid selects a key from a JWKS. Returns { key, kid, thumbprintKid, format }.
 */
export function loadPublicKey(text, preferKid = null) {
  const s = String(text).trim();
  if (!s) throw new UsageError("public key is empty");
  if (s.includes("-----BEGIN")) {
    let key;
    try { key = crypto.createPublicKey(s.replace(/\\n/g, "\n")); } catch (e) { throw new UsageError("public key PEM could not be parsed: " + e.message); }
    if (key.asymmetricKeyType !== "ed25519") throw new UsageError("PEM key must be Ed25519, got " + key.asymmetricKeyType);
    const jwk = key.export({ format: "jwk" });
    return { key, kid: null, thumbprintKid: "aro-" + jwkThumbprint(jwk).slice(0, 16), format: "pem" };
  }
  if (s.startsWith("{")) {
    let obj;
    try { obj = JSON.parse(s); } catch (e) { throw new UsageError("public key JSON could not be parsed: " + e.message); }
    if (Array.isArray(obj.keys)) {
      const keys = obj.keys.filter((k) => isObj(k) && k.kty === "OKP" && k.crv === "Ed25519");
      if (keys.length === 0) throw new UsageError("JWKS has no OKP Ed25519 keys");
      let pick = keys.length === 1 ? keys[0] : null;
      if (preferKid) pick = keys.find((k) => k.kid === preferKid) ?? pick;
      if (!pick) throw new UsageError("JWKS has " + keys.length + " keys and none matches kid " + (preferKid ?? "(none)"));
      return { ...jwkToPublicKey(pick), format: "jwks" };
    }
    return { ...jwkToPublicKey(obj), format: "jwk" };
  }
  if (/^[0-9a-fA-F]{64}$/.test(s)) return { ...describeRaw(Buffer.from(s, "hex")), format: "hex" };
  const dec = decodeBytes(s);
  if (dec && dec.bytes.length === 32) return { ...describeRaw(dec.bytes), format: dec.encoding };
  if (dec && dec.bytes.length === 44 && dec.bytes.subarray(0, 12).equals(SPKI_ED25519_PREFIX)) {
    return { ...describeRaw(dec.bytes.subarray(12)), format: "spki-der-" + dec.encoding };
  }
  throw new UsageError("public key must be SPKI PEM, JWK JSON, JWKS JSON, raw 32-byte base64 or base64url, or 64-char hex");
}

function describeRaw(raw) {
  const key = rawToPublicKey(raw);
  const jwk = key.export({ format: "jwk" });
  return { key, kid: null, thumbprintKid: "aro-" + jwkThumbprint(jwk).slice(0, 16) };
}

export function loadPrivateKey(text) {
  let key;
  const s = String(text).trim();
  try {
    if (s.startsWith("{")) {
      const jwk = JSON.parse(s);
      if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.d !== "string") throw new Error("JWK must be a private OKP Ed25519 key with d");
      key = crypto.createPrivateKey({ key: jwk, format: "jwk" });
    } else {
      key = crypto.createPrivateKey(s.replace(/\\n/g, "\n"));
    }
  } catch (e) {
    throw new UsageError("private key could not be parsed: " + e.message);
  }
  if (key.asymmetricKeyType !== "ed25519") throw new UsageError("private key must be Ed25519, got " + key.asymmetricKeyType);
  return key;
}

function decodeSignature(sig) {
  if (typeof sig !== "string") return null;
  const s = sig.trim();
  if (/^[0-9a-fA-F]{128}$/.test(s)) return Buffer.from(s, "hex");
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) {
    const b = Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    if (b.length === 64) return b;
  }
  return null;
}

const HASH_FIELDS = ["payload_sha256", "artifact_sha256", "body_sha256", "delivered_sha256"];

function findHashField(receipt) {
  for (const f of HASH_FIELDS) {
    if (typeof receipt[f] === "string") return { field: f, value: receipt[f] };
    if (isObj(receipt.hashes) && typeof receipt.hashes[f] === "string") return { field: "hashes." + f, value: receipt.hashes[f] };
  }
  return null;
}

function parseTime(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v !== "string") return NaN;
  if (/^\d+$/.test(v)) { const n = Number(v); return n < 1e12 ? n * 1000 : n; }
  return Date.parse(v);
}

const FUTURE_SKEW_MS = 5 * 60 * 1000;

/** Detect which envelope a parsed receipt uses. */
export function detectFormat(doc) {
  if (typeof doc === "string") return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(doc.trim()) ? "oracle-jws" : null;
  if (!isObj(doc)) return null;
  if (typeof doc.jws === "string" || typeof doc.summary_jws === "string" || Array.isArray(doc.receipts)) return "oracle-envelope";
  if (typeof doc.signature === "string" || typeof doc.sig === "string") return "generic";
  return null;
}

function check(id, ok, message) { return { id, ok, message }; }

function keyIdChecks(checks, receiptKid, headerKid, pub) {
  const claimed = headerKid ?? receiptKid ?? null;
  if (pub.kid) {
    if (claimed === null) checks.push(check("key_id", true, "key carries kid " + pub.kid + "; receipt names no kid"));
    else checks.push(check("key_id", claimed === pub.kid, claimed === pub.kid ? "kid " + claimed + " matches key" : "kid " + claimed + " does not match key kid " + pub.kid));
  } else if (claimed && claimed.startsWith("aro-")) {
    checks.push(check("key_id", claimed === pub.thumbprintKid, claimed === pub.thumbprintKid ? "kid " + claimed + " matches RFC 7638 thumbprint of key" : "kid " + claimed + " does not match key thumbprint " + pub.thumbprintKid));
  }
  if (headerKid && receiptKid && headerKid !== receiptKid) {
    checks.push(check("kid_consistency", false, "JWS header kid " + headerKid + " differs from receipt kid " + receiptKid));
  } else if (headerKid && receiptKid) {
    checks.push(check("kid_consistency", true, "JWS header kid matches receipt kid"));
  }
  return claimed;
}

function timeChecks(checks, receipt, nowMs) {
  const issued = receipt.issued_at ?? receipt.iat ?? null;
  if (issued !== null) {
    const t = parseTime(issued);
    if (Number.isNaN(t)) checks.push(check("issued_at", false, "issued_at is not a valid timestamp: " + JSON.stringify(issued)));
    else if (t > nowMs + FUTURE_SKEW_MS) checks.push(check("issued_at", false, "issued_at " + new Date(t).toISOString() + " is in the future relative to " + new Date(nowMs).toISOString()));
    else checks.push(check("issued_at", true, "issued_at " + new Date(t).toISOString() + " is not in the future"));
  }
  const exp = receipt.expires_at ?? receipt.exp ?? null;
  if (exp !== null) {
    const t = parseTime(exp);
    if (Number.isNaN(t)) checks.push(check("expires_at", false, "expires_at is not a valid timestamp: " + JSON.stringify(exp)));
    else if (nowMs >= t) checks.push(check("expires_at", false, "receipt expired at " + new Date(t).toISOString() + " (now " + new Date(nowMs).toISOString() + ")"));
    else checks.push(check("expires_at", true, "receipt valid until " + new Date(t).toISOString()));
    const ti = issued !== null ? parseTime(issued) : NaN;
    if (!Number.isNaN(t) && !Number.isNaN(ti) && t <= ti) checks.push(check("time_order", false, "expires_at is not after issued_at"));
  }
  if (typeof receipt.ttl_seconds === "number" && issued !== null && exp === null) {
    const ti = parseTime(issued);
    if (!Number.isNaN(ti)) {
      const t = ti + receipt.ttl_seconds * 1000;
      checks.push(check("expires_at", nowMs < t, nowMs < t ? "within ttl_seconds, valid until " + new Date(t).toISOString() : "ttl_seconds elapsed at " + new Date(t).toISOString()));
    }
  }
  return issued;
}

function payloadChecks(checks, receipt, payload) {
  if (!payload) return;
  const found = findHashField(receipt);
  const raw = sha256Hex(payload.bytes);
  const candidates = [{ how: "raw bytes", hash: raw }];
  if (payload.json !== undefined) candidates.push({ how: "canonical JSON", hash: canonicalSha256(payload.json) });
  if (!found) {
    checks.push(check("payload_sha256", false, "receipt carries no payload_sha256, artifact_sha256, body_sha256, or delivered_sha256 to compare against --payload"));
    return;
  }
  const want = found.value.toLowerCase().replace(/^sha256[:=]/, "");
  const hit = candidates.find((c) => c.hash === want);
  checks.push(check("payload_sha256", Boolean(hit), hit ? found.field + " matches --payload (" + hit.how + ")" : found.field + " " + found.value + " does not match --payload (raw " + raw + (candidates[1] ? ", canonical " + candidates[1].hash : "") + ")"));
}

function verifyJwsString(jws, pub, label) {
  const checks = [];
  const parts = String(jws).trim().split(".");
  if (parts.length !== 3 || !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p))) {
    return { checks: [check(label + "jws_format", false, "JWS must be three base64url parts")], header: null, receipt: null };
  }
  const [h, p, s] = parts;
  let header;
  try { header = JSON.parse(Buffer.from(h, "base64url").toString("utf8")); } catch { header = null; }
  if (!isObj(header)) return { checks: [check(label + "jws_header", false, "JWS header is not a JSON object")], header: null, receipt: null };
  checks.push(check(label + "jws_alg", header.alg === "EdDSA", header.alg === "EdDSA" ? "header alg EdDSA" : "header alg must be EdDSA, got " + JSON.stringify(header.alg)));
  const sig = Buffer.from(s, "base64url");
  let sigOk = false;
  if (sig.length !== 64) checks.push(check(label + "signature", false, "signature must be 64 bytes, got " + sig.length));
  else {
    sigOk = header.alg === "EdDSA" && crypto.verify(null, Buffer.from(h + "." + p, "ascii"), pub.key, sig);
    checks.push(check(label + "signature", sigOk, sigOk ? "Ed25519 signature valid over JWS signing input" : "Ed25519 signature invalid"));
  }
  let receipt = null;
  try { receipt = JSON.parse(Buffer.from(p, "base64url").toString("utf8")); } catch { /* handled below */ }
  checks.push(check(label + "jws_payload", isObj(receipt), isObj(receipt) ? "JWS payload decodes to a JSON object" : "JWS payload is not a JSON object"));
  return { checks, header, receipt: isObj(receipt) ? receipt : null };
}

/**
 * Verify one receipt document.
 * doc: parsed JSON (or a bare JWS string). pub: result of loadPublicKey or null (then doc must embed a key).
 * payload: { bytes, json } or null. now: Date.
 */
export function verifyReceipt(doc, pub, { payload = null, now = new Date(), label = "" } = {}) {
  const checks = [];
  const nowMs = now.getTime();
  const format = detectFormat(doc);
  if (!format) {
    return { ok: false, verdict: "INVALID", format: null, checks: [check("format", false, "receipt is not an Agent-Receipt-Oracle envelope, compact JWS, or signed generic envelope")], receiptId: null, keyId: null, issuedAt: null };
  }
  let receipt = null;
  let headerKid = null;

  if (format === "oracle-jws" || format === "oracle-envelope") {
    const env = format === "oracle-jws" ? { jws: doc } : doc;
    if (!pub && isObj(env.public_key_jwk)) pub = { ...jwkToPublicKey(env.public_key_jwk), format: "embedded-jwk" };
    if (!pub) throw new UsageError("--pubkey is required (receipt carries no embedded public key)");
    const jws = typeof env.jws === "string" ? env.jws : env.summary_jws;
    if (typeof jws !== "string") {
      // Batch envelope: verify each item receipt and the summary.
      const items = [];
      for (const [i, r] of env.receipts.entries()) {
        items.push(verifyReceipt(r, pub, { payload: null, now, label: "receipts[" + i + "]." }));
      }
      const allOk = items.every((r) => r.ok);
      return { ok: allOk, verdict: allOk ? "VALID" : "INVALID", format: "oracle-batch", checks: [check("batch", allOk, items.filter((r) => r.ok).length + " of " + items.length + " batch receipts valid")], items, receiptId: env.batch_id ?? null, keyId: pub.kid ?? pub.thumbprintKid, issuedAt: null };
    }
    const v = verifyJwsString(jws, pub, label);
    checks.push(...v.checks);
    receipt = v.receipt;
    headerKid = v.header && typeof v.header.kid === "string" ? v.header.kid : null;
    if (receipt && isObj(env.receipt)) {
      const same = canonicalJson(env.receipt) === canonicalJson(receipt);
      checks.push(check(label + "receipt_matches_jws", same, same ? "attached receipt equals the signed JWS payload" : "attached receipt differs from the signed JWS payload"));
    }
    if (receipt && isObj(env.hashes) && typeof env.hashes.receipt_sha256 === "string") {
      const got = canonicalSha256(receipt);
      const same = got === env.hashes.receipt_sha256.toLowerCase();
      checks.push(check(label + "receipt_sha256", same, same ? "hashes.receipt_sha256 matches signed receipt" : "hashes.receipt_sha256 " + env.hashes.receipt_sha256 + " does not match signed receipt " + got));
    }
    if (receipt && isObj(env.hashes) && isObj(receipt.hashes)) {
      for (const f of ["expected_sha256", "delivered_sha256"]) {
        if (typeof env.hashes[f] === "string" && typeof receipt.hashes[f] === "string" && env.hashes[f] !== receipt.hashes[f]) {
          checks.push(check(label + "hashes_" + f, false, "envelope hashes." + f + " differs from signed receipt hashes." + f));
        }
      }
    }
    if (receipt && typeof env.receipt_id === "string" && typeof receipt.receipt_id === "string" && env.receipt_id !== receipt.receipt_id) {
      checks.push(check(label + "receipt_id", false, "envelope receipt_id differs from signed receipt_id"));
    }
    if (receipt && typeof env.verdict === "string" && typeof receipt.verdict === "string" && env.verdict !== receipt.verdict) {
      checks.push(check(label + "verdict", false, "envelope verdict " + env.verdict + " differs from signed verdict " + receipt.verdict));
    }
    if (receipt && env.semantic_diff !== undefined && typeof receipt.semantic_diff_sha256 === "string") {
      const same = canonicalSha256(env.semantic_diff) === receipt.semantic_diff_sha256;
      checks.push(check(label + "semantic_diff_sha256", same, same ? "semantic_diff matches signed semantic_diff_sha256" : "semantic_diff does not match signed semantic_diff_sha256"));
    }
  } else {
    const env = doc;
    if (!pub && isObj(env.public_key_jwk)) pub = { ...jwkToPublicKey(env.public_key_jwk), format: "embedded-jwk" };
    if (!pub && typeof env.public_key === "string") pub = loadPublicKey(env.public_key);
    if (!pub) throw new UsageError("--pubkey is required (receipt carries no embedded public key)");
    const signedField = ["payload", "receipt", "claims", "data"].find((f) => env[f] !== undefined);
    receipt = signedField ? (isObj(env[signedField]) ? env[signedField] : null) : Object.fromEntries(Object.entries(env).filter(([k]) => !["signature", "sig", "public_key", "public_key_jwk"].includes(k)));
    if (!isObj(receipt)) {
      checks.push(check(label + "payload", false, "signed payload must be a JSON object"));
      receipt = null;
    }
    const alg = env.alg ?? env.algorithm ?? (receipt && receipt.alg) ?? null;
    if (alg !== null) {
      const okAlg = /^(ed25519|eddsa)$/i.test(String(alg));
      checks.push(check(label + "alg", okAlg, okAlg ? "alg " + alg : "alg must be Ed25519 or EdDSA, got " + JSON.stringify(alg)));
    }
    const sig = decodeSignature(env.signature ?? env.sig);
    if (!receipt) { /* skip */ }
    else if (!sig) checks.push(check(label + "signature", false, "signature must be a 64-byte Ed25519 signature in base64, base64url, or hex"));
    else {
      const ok = crypto.verify(null, Buffer.from(canonicalJson(receipt), "utf8"), pub.key, sig);
      checks.push(check(label + "signature", ok, ok ? "Ed25519 signature valid over canonical JSON payload" : "Ed25519 signature invalid over canonical JSON payload"));
    }
  }

  let keyId = pub ? (pub.kid ?? pub.thumbprintKid) : null;
  let issuedAt = null;
  if (receipt) {
    const receiptKid = typeof receipt.kid === "string" ? receipt.kid : typeof receipt.key_id === "string" ? receipt.key_id : null;
    const claimed = keyIdChecks(checks, receiptKid, headerKid, pub);
    if (claimed) keyId = claimed;
    issuedAt = timeChecks(checks, receipt, nowMs) ?? null;
    payloadChecks(checks, receipt, payload);
  }
  if (label) for (const c of checks) if (!c.id.startsWith(label)) c.id = label + c.id;
  const ok = checks.length > 0 && checks.every((c) => c.ok);
  return {
    ok,
    verdict: ok ? "VALID" : "INVALID",
    format,
    checks,
    receiptId: receipt ? (receipt.receipt_id ?? receipt.id ?? receipt.batch_id ?? null) : null,
    keyId,
    issuedAt,
    receiptVerdict: receipt && typeof receipt.verdict === "string" ? receipt.verdict : null,
    receipt,
  };
}

/** Sign a payload into a generic envelope: signature over canonical JSON. */
export function signPayload(payload, privateKey, { keyId = null, issuedAt = null, expiresAt = null } = {}) {
  if (!isObj(payload)) throw new UsageError("payload must be a JSON object");
  const pub = crypto.createPublicKey(privateKey).export({ format: "jwk" });
  const kid = keyId ?? "aro-" + jwkThumbprint(pub).slice(0, 16);
  const receipt = { ...payload };
  if (receipt.kid === undefined && receipt.key_id === undefined) receipt.kid = kid;
  if (issuedAt && receipt.issued_at === undefined) receipt.issued_at = issuedAt;
  if (expiresAt && receipt.expires_at === undefined) receipt.expires_at = expiresAt;
  const sig = crypto.sign(null, Buffer.from(canonicalJson(receipt), "utf8"), privateKey);
  return { payload: receipt, signature: sig.toString("base64url"), alg: "Ed25519", kid, payload_sha256: canonicalSha256(receipt) };
}

/** Sign a payload as an Agent-Receipt-Oracle compact JWS envelope. */
export function signOracleJws(payload, privateKey, { keyId = null } = {}) {
  if (!isObj(payload)) throw new UsageError("payload must be a JSON object");
  const pub = crypto.createPublicKey(privateKey).export({ format: "jwk" });
  const kid = keyId ?? payload.kid ?? "aro-" + jwkThumbprint(pub).slice(0, 16);
  const header = { alg: "EdDSA", typ: "JWT", kid };
  const input = Buffer.from(JSON.stringify(header)).toString("base64url") + "." + Buffer.from(canonicalJson(payload)).toString("base64url");
  const sig = crypto.sign(null, Buffer.from(input, "ascii"), privateKey);
  return input + "." + sig.toString("base64url");
}
