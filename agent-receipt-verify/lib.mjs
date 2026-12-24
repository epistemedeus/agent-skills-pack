// agent-receipt-verify core. Node 22 built-ins only.
import crypto from "node:crypto";

export const VERSION = "1.0.0";
export const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const FUTURE_SKEW_MS = 5 * 60 * 1000;
const HASH_FIELDS = ["payload_sha256", "artifact_sha256", "body_sha256", "delivered_sha256"];
const B64URL = /^[A-Za-z0-9_-]+$/;

export class UsageError extends Error {}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const check = (id, ok, message) => ({ id, ok: Boolean(ok), message });

/** Deterministic JSON: sorted keys, arrays in order, undefined dropped. Matches Agent-Receipt-Oracle canonicalJson. */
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

/** RFC 7638 thumbprint of an OKP JWK, base64url. */
export function jwkThumbprint(jwk) {
  return crypto.createHash("sha256").update(canonicalJson({ crv: jwk.crv, kty: jwk.kty, x: jwk.x })).digest("base64url");
}

/** Agent-Receipt-Oracle default kid: "aro-" plus the first 16 thumbprint characters. */
export const thumbprintKid = (jwk) => "aro-" + jwkThumbprint(jwk).slice(0, 16);

function decodeX(x) {
  if (typeof x !== "string" || !B64URL.test(x)) return null;
  const raw = Buffer.from(x, "base64url");
  return raw.length === 32 ? raw : null;
}

function publicKeyFromRaw(raw) {
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: "der", type: "spki" });
}

/** Validate one JWKS entry. Returns { ok, issues[], key? }. */
export function inspectJwk(jwk, index) {
  const issues = [];
  if (!isObj(jwk)) return { index, ok: false, ed25519: false, issues: ["entry is not a JSON object"] };
  const ed = jwk.kty === "OKP" && jwk.crv === "Ed25519";
  if (!ed) {
    return { index, ok: true, ed25519: false, kid: typeof jwk.kid === "string" ? jwk.kid : null, issues: ["not an OKP Ed25519 key (kty " + JSON.stringify(jwk.kty) + ", crv " + JSON.stringify(jwk.crv) + "), skipped"] };
  }
  const raw = decodeX(jwk.x);
  if (!raw) issues.push("x must be a base64url encoded 32-byte Ed25519 public key");
  if (typeof jwk.kid !== "string" || !jwk.kid) issues.push("kid is missing");
  if (jwk.alg !== undefined && jwk.alg !== "EdDSA") issues.push("alg should be EdDSA, got " + JSON.stringify(jwk.alg));
  if (jwk.use !== undefined && jwk.use !== "sig") issues.push("use should be sig, got " + JSON.stringify(jwk.use));
  if (jwk.d !== undefined) issues.push("entry contains private key material (d)");
  let key = null;
  let tp = null;
  if (raw) {
    try {
      key = publicKeyFromRaw(raw);
      tp = thumbprintKid({ crv: "Ed25519", kty: "OKP", x: jwk.x });
    } catch (e) {
      issues.push("x could not be imported: " + e.message);
    }
    if (tp && typeof jwk.kid === "string" && jwk.kid.startsWith("aro-") && jwk.kid !== tp) {
      issues.push("kid " + jwk.kid + " does not match RFC 7638 thumbprint kid " + tp);
    }
  }
  return {
    index, ok: issues.length === 0, ed25519: true,
    kid: typeof jwk.kid === "string" ? jwk.kid : null,
    x: typeof jwk.x === "string" ? jwk.x : null,
    thumbprintKid: tp,
    issues,
    key, jwk,
  };
}

/**
 * Parse key material text: JWKS ({ keys: [...] }), a single JWK, or SPKI PEM.
 * Returns { format, keys: [inspected], checks: [...] } where keys holds usable Ed25519 entries.
 */
export function parseKeySource(text) {
  const s = String(text).trim();
  if (!s) throw new UsageError("key source is empty");
  if (s.includes("-----BEGIN")) {
    let key;
    try { key = crypto.createPublicKey(s.replace(/\\n/g, "\n")); } catch (e) { throw new UsageError("PEM key could not be parsed: " + e.message); }
    if (key.asymmetricKeyType !== "ed25519") throw new UsageError("PEM key must be Ed25519, got " + key.asymmetricKeyType);
    const jwk = key.export({ format: "jwk" });
    const entry = { index: 0, ok: true, ed25519: true, kid: null, x: jwk.x, thumbprintKid: thumbprintKid(jwk), issues: [], key, jwk };
    return { format: "pem", entries: [entry], keys: [entry], checks: [check("pem", true, "SPKI PEM Ed25519 public key loaded, thumbprint kid " + entry.thumbprintKid)] };
  }
  let doc;
  try { doc = JSON.parse(s); } catch (e) { throw new UsageError("key source is not valid JSON or PEM: " + e.message); }
  let list;
  let format;
  if (isObj(doc) && Array.isArray(doc.keys)) { list = doc.keys; format = "jwks"; }
  else if (isObj(doc) && typeof doc.kty === "string") { list = [doc]; format = "jwk"; }
  else throw new UsageError("key source must be a JWKS ({ keys: [...] }), a JWK, or an SPKI PEM");
  const entries = list.map((k, i) => inspectJwk(k, i));
  return { format, entries, keys: entries.filter((e) => e.ed25519 && e.key), checks: [] };
}

/** jwks-check: a keyset is valid when it holds at least one usable OKP Ed25519 key and every Ed25519 entry is well formed. */
export function checkJwks(text, source = null) {
  const ks = parseKeySource(text);
  const checks = [...ks.checks];
  const ed = ks.entries.filter((e) => e.ed25519);
  checks.push(check("ed25519_keys", ed.length > 0, ed.length > 0 ? ed.length + " OKP Ed25519 key(s) found in " + ks.format : "no OKP Ed25519 keys found in " + ks.format));
  for (const e of ed) {
    checks.push(check("key[" + e.index + "]", e.ok, e.ok ? "kid " + e.kid + " is a valid OKP Ed25519 signing key (thumbprint kid " + e.thumbprintKid + ")" : "key[" + e.index + "]: " + e.issues.join("; ")));
  }
  const kids = ed.map((e) => e.kid).filter(Boolean);
  const dup = kids.filter((k, i) => kids.indexOf(k) !== i);
  if (dup.length) checks.push(check("unique_kids", false, "duplicate kid(s): " + [...new Set(dup)].join(", ")));
  else if (kids.length) checks.push(check("unique_kids", true, "all kid values are unique"));
  const ok = checks.every((c) => c.ok);
  return {
    ok, verdict: ok ? "VALID" : "INVALID", source, format: ks.format,
    keyCount: ks.entries.length, ed25519Count: ed.length,
    keys: ks.entries.map((e) => ({ index: e.index, kid: e.kid, ed25519: e.ed25519, ok: e.ok, thumbprintKid: e.thumbprintKid ?? null, issues: e.issues })),
    checks,
  };
}

function parseTime(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v !== "string") return NaN;
  if (/^\d+$/.test(v)) { const n = Number(v); return n < 1e12 ? n * 1000 : n; }
  return Date.parse(v);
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

export function isCompactJws(s) {
  return typeof s === "string" && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(s.trim());
}

/** Detect the receipt shape. */
export function detectFormat(doc) {
  if (typeof doc === "string") return isCompactJws(doc) ? "compact-jws" : null;
  if (!isObj(doc)) return null;
  if (Array.isArray(doc.receipts) || typeof doc.summary_jws === "string") return "batch";
  if (typeof doc.jws === "string") return "oracle-envelope";
  if (typeof doc.signature === "string" || typeof doc.sig === "string") return "generic";
  return null;
}

function jwsHeaderKid(jws) {
  try {
    const h = JSON.parse(Buffer.from(String(jws).trim().split(".")[0], "base64url").toString("utf8"));
    return isObj(h) && typeof h.kid === "string" ? h.kid : null;
  } catch { return null; }
}

/** Kid claimed by a receipt document: JWS protected header kid, else envelope or receipt kid. */
export function claimedKid(doc) {
  if (typeof doc === "string") return jwsHeaderKid(doc);
  if (!isObj(doc)) return null;
  const jws = typeof doc.jws === "string" ? doc.jws : typeof doc.summary_jws === "string" ? doc.summary_jws
    : Array.isArray(doc.receipts) && isObj(doc.receipts[0]) ? doc.receipts[0].jws : null;
  if (typeof jws === "string") { const k = jwsHeaderKid(jws); if (k) return k; }
  for (const o of [doc, doc.receipt, doc.payload, doc.claims, doc.data]) {
    if (isObj(o)) { const k = o.kid ?? o.key_id; if (typeof k === "string") return k; }
  }
  return null;
}

/**
 * Select the verification key for a claimed kid from the parsed key source.
 * Returns { entry, checks }.
 */
export function selectKey(ks, kid) {
  const checks = [];
  const usable = ks.keys.filter((e) => e.ok);
  if (ks.keys.length === 0) {
    checks.push(check("key_lookup", false, "key source has no usable OKP Ed25519 keys"));
    return { entry: null, checks };
  }
  let entry = null;
  if (kid) {
    entry = ks.keys.find((e) => e.kid === kid) ?? null;
    if (!entry && ks.format !== "jwks" && ks.keys.length === 1 && !ks.keys[0].kid) entry = ks.keys[0];
    if (!entry && ks.format === "jwks") {
      entry = ks.keys.find((e) => e.thumbprintKid === kid) ?? null;
      if (entry) checks.push(check("key_lookup", true, "kid " + kid + " matched by RFC 7638 thumbprint to key with kid " + JSON.stringify(entry.kid)));
    }
    if (!entry) {
      const have = ks.keys.map((e) => e.kid ?? e.thumbprintKid).join(", ");
      checks.push(check("key_lookup", false, "kid " + kid + " is not in the key source (available: " + have + ")"));
      return { entry: null, checks };
    }
    if (!checks.length) checks.push(check("key_lookup", true, "kid " + kid + " found in " + ks.format));
  } else {
    const pool = usable.length ? usable : ks.keys;
    if (pool.length === 1) { entry = pool[0]; checks.push(check("key_lookup", true, "receipt names no kid; using the single Ed25519 key " + (entry.kid ?? entry.thumbprintKid))); }
    else { checks.push(check("key_lookup", false, "receipt names no kid and the key source holds " + pool.length + " Ed25519 keys")); return { entry: null, checks }; }
  }
  if (!entry.ok) checks.push(check("key_valid", false, "selected key is malformed: " + entry.issues.join("; ")));
  if (kid && kid.startsWith("aro-")) {
    const same = kid === entry.thumbprintKid;
    checks.push(check("kid_thumbprint", same, same ? "kid " + kid + " matches the RFC 7638 thumbprint of the key" : "kid " + kid + " does not match the key thumbprint kid " + entry.thumbprintKid));
  }
  return { entry, checks };
}

function timeChecks(checks, receipt, nowMs, label) {
  const issued = receipt.issued_at ?? receipt.iat ?? null;
  if (issued !== null) {
    const t = parseTime(issued);
    if (Number.isNaN(t)) checks.push(check(label + "issued_at", false, "issued_at is not a valid timestamp: " + JSON.stringify(issued)));
    else if (t > nowMs + FUTURE_SKEW_MS) checks.push(check(label + "issued_at", false, "issued_at " + new Date(t).toISOString() + " is in the future relative to " + new Date(nowMs).toISOString()));
    else checks.push(check(label + "issued_at", true, "issued_at " + new Date(t).toISOString() + " is not in the future"));
  }
  const exp = receipt.expires_at ?? receipt.exp ?? null;
  if (exp !== null) {
    const t = parseTime(exp);
    if (Number.isNaN(t)) checks.push(check(label + "expires_at", false, "expires_at is not a valid timestamp: " + JSON.stringify(exp)));
    else if (nowMs >= t) checks.push(check(label + "expires_at", false, "receipt expired at " + new Date(t).toISOString() + " (now " + new Date(nowMs).toISOString() + ")"));
    else checks.push(check(label + "expires_at", true, "receipt valid until " + new Date(t).toISOString()));
  }
  if (typeof receipt.ttl_seconds === "number" && issued !== null && exp === null) {
    const ti = parseTime(issued);
    if (!Number.isNaN(ti)) {
      const t = ti + receipt.ttl_seconds * 1000;
      checks.push(check(label + "expires_at", nowMs < t, nowMs < t ? "within ttl_seconds, valid until " + new Date(t).toISOString() : "ttl_seconds elapsed at " + new Date(t).toISOString()));
    }
  }
  return issued;
}

function findHashField(receipt) {
  for (const f of HASH_FIELDS) {
    if (typeof receipt[f] === "string") return { field: f, value: receipt[f] };
    if (isObj(receipt.hashes) && typeof receipt.hashes[f] === "string") return { field: "hashes." + f, value: receipt.hashes[f] };
  }
  return null;
}

function payloadChecks(checks, receipt, payload, label) {
  if (!payload) return;
  const found = findHashField(receipt);
  const raw = sha256Hex(payload.bytes);
  const candidates = [{ how: "raw bytes", hash: raw }];
  if (payload.json !== undefined) candidates.push({ how: "canonical JSON", hash: canonicalSha256(payload.json) });
  if (!found) {
    checks.push(check(label + "payload_sha256", false, "signed receipt carries no payload_sha256, artifact_sha256, body_sha256, or delivered_sha256 to compare with --payload"));
    return;
  }
  const want = found.value.toLowerCase().replace(/^sha256[:=]/, "");
  const hit = candidates.find((c) => c.hash === want);
  checks.push(check(label + "payload_sha256", Boolean(hit), hit ? found.field + " matches --payload (" + hit.how + ")" : found.field + " " + found.value + " does not match --payload (raw " + raw + (candidates[1] ? ", canonical " + candidates[1].hash : "") + ")"));
}

function verifyCompact(jws, entry, label) {
  const checks = [];
  const parts = String(jws).trim().split(".");
  if (parts.length !== 3 || !parts.every((p) => B64URL.test(p))) return { checks: [check(label + "jws_format", false, "JWS must be three base64url parts")], header: null, receipt: null };
  const [h, p, s] = parts;
  let header = null;
  try { header = JSON.parse(Buffer.from(h, "base64url").toString("utf8")); } catch { /* reported */ }
  if (!isObj(header)) return { checks: [check(label + "jws_header", false, "JWS protected header is not a JSON object")], header: null, receipt: null };
  checks.push(check(label + "jws_alg", header.alg === "EdDSA", header.alg === "EdDSA" ? "protected header alg EdDSA" : "protected header alg must be EdDSA, got " + JSON.stringify(header.alg)));
  if (header.crit !== undefined) checks.push(check(label + "jws_crit", false, "protected header carries crit " + JSON.stringify(header.crit)));
  const sig = Buffer.from(s, "base64url");
  if (sig.length !== 64) checks.push(check(label + "signature", false, "signature must be 64 bytes, got " + sig.length));
  else if (!entry) checks.push(check(label + "signature", false, "signature not checked: no matching key"));
  else {
    const ok = header.alg === "EdDSA" && crypto.verify(null, Buffer.from(h + "." + p, "ascii"), entry.key, sig);
    checks.push(check(label + "signature", ok, ok ? "Ed25519 signature valid over JWS signing input" : "Ed25519 signature invalid"));
  }
  let receipt = null;
  try { receipt = JSON.parse(Buffer.from(p, "base64url").toString("utf8")); } catch { /* reported */ }
  checks.push(check(label + "jws_payload", isObj(receipt), isObj(receipt) ? "JWS payload decodes to a JSON object" : "JWS payload is not a JSON object"));
  return { checks, header, receipt: isObj(receipt) ? receipt : null };
}

function agree(checks, label, id, a, b, what) {
  if (a === undefined || b === undefined) return;
  const same = canonicalJson(a) === canonicalJson(b);
  checks.push(check(label + id, same, same ? what + " matches the signed receipt" : what + " differs from the signed receipt"));
}

/**
 * Verify one receipt document against a parsed key source.
 * payload: { bytes, json } or null. now: Date.
 */
export function verifyReceipt(doc, ks, { payload = null, now = new Date(), label = "" } = {}) {
  const checks = [];
  const nowMs = now.getTime();
  const format = detectFormat(doc);
  const base = { format, receiptId: null, keyId: null, issuedAt: null, receiptVerdict: null, receipt: null };
  if (!format) return { ...base, ok: false, verdict: "INVALID", checks: [check(label + "format", false, "receipt is not a compact EdDSA JWS, an Agent-Receipt-Oracle envelope, a batch response, or a generic signed envelope")] };

  if (format === "batch") {
    const items = (Array.isArray(doc.receipts) ? doc.receipts : []).map((r, i) => {
      if (isObj(r) && typeof r.error === "string" && typeof r.jws !== "string") {
        return { ok: true, verdict: "SKIPPED", format: null, checks: [check("item", true, "batch item " + i + " is an unsigned input error: " + r.error)], receiptId: null, keyId: null, issuedAt: null };
      }
      return verifyReceipt(r, ks, { payload, now, label: "receipts[" + i + "]." });
    });
    let summary = null;
    if (typeof doc.summary_jws === "string") {
      summary = verifyReceipt(doc.summary_jws, ks, { now, label: "summary." });
      if (summary.receipt && doc.summary !== undefined) {
        const same = canonicalJson(doc.summary) === canonicalJson(summary.receipt);
        summary.checks.push(check("summary_matches_jws", same, same ? "attached summary equals the signed summary" : "attached summary differs from the signed summary"));
      }
      if (summary.receipt && Array.isArray(summary.receipt.receipt_sha256s)) {
        const got = items.map((it) => (it.receipt ? canonicalSha256(it.receipt) : null));
        const same = JSON.stringify(got) === JSON.stringify(summary.receipt.receipt_sha256s);
        summary.checks.push(check("summary_receipt_sha256s", same, same ? "summary receipt_sha256s match the batch receipts" : "summary receipt_sha256s do not match the batch receipts"));
      }
      summary.ok = summary.checks.every((c) => c.ok);
      summary.verdict = summary.ok ? "VALID" : "INVALID";
    }
    const signed = items.filter((it) => it.verdict !== "SKIPPED");
    const ok = items.length > 0 && items.every((it) => it.ok) && (!summary || summary.ok);
    const out = {
      ...base, ok, verdict: ok ? "VALID" : "INVALID",
      checks: [check("batch", ok, signed.filter((it) => it.ok).length + " of " + signed.length + " batch receipts valid" + (summary ? "; summary " + summary.verdict : ""))],
      items, receiptId: doc.batch_id ?? null, keyId: (summary && summary.keyId) ?? items.find((it) => it.keyId)?.keyId ?? null,
      issuedAt: summary ? summary.issuedAt : null,
    };
    if (summary) out.summary = summary;
    if (items.length === 0) out.checks.push(check("batch_items", false, "batch holds no receipts"));
    return out;
  }

  let receipt = null;
  let headerKid = null;
  let receiptKid = null;
  const kid = claimedKid(doc);

  if (format === "compact-jws" || format === "oracle-envelope") {
    const env = format === "compact-jws" ? { jws: doc } : doc;
    headerKid = jwsHeaderKid(env.jws);
    const sel = selectKey(ks, kid);
    checks.push(...sel.checks.map((c) => ({ ...c, id: label + c.id })));
    const v = verifyCompact(env.jws, sel.entry, label);
    checks.push(...v.checks);
    receipt = v.receipt;
    if (receipt) {
      receiptKid = typeof receipt.kid === "string" ? receipt.kid : null;
      if (format === "oracle-envelope") {
        if (isObj(env.receipt)) agree(checks, label, "receipt_matches_jws", env.receipt, receipt, "attached receipt");
        if (isObj(env.hashes)) {
          if (typeof env.hashes.receipt_sha256 === "string") {
            const got = canonicalSha256(receipt);
            const same = got === env.hashes.receipt_sha256.toLowerCase();
            checks.push(check(label + "receipt_sha256", same, same ? "hashes.receipt_sha256 matches the signed receipt" : "hashes.receipt_sha256 " + env.hashes.receipt_sha256 + " does not match the signed receipt " + got));
          }
          if (isObj(receipt.hashes)) for (const f of ["expected_sha256", "delivered_sha256"]) {
            if (typeof env.hashes[f] === "string" && typeof receipt.hashes[f] === "string") agree(checks, label, "hashes_" + f, env.hashes[f], receipt.hashes[f], "envelope hashes." + f);
          }
        }
        if (typeof env.receipt_id === "string") agree(checks, label, "receipt_id", env.receipt_id, receipt.receipt_id, "envelope receipt_id");
        if (typeof env.verdict === "string") agree(checks, label, "verdict", env.verdict, receipt.verdict, "envelope verdict");
        if (env.semantic_diff !== undefined && typeof receipt.semantic_diff_sha256 === "string") {
          const same = canonicalSha256(env.semantic_diff) === receipt.semantic_diff_sha256;
          checks.push(check(label + "semantic_diff_sha256", same, same ? "semantic_diff matches signed semantic_diff_sha256" : "semantic_diff does not match signed semantic_diff_sha256"));
        }
      }
    }
    if (sel.entry) base.keyId = sel.entry.kid ?? sel.entry.thumbprintKid;
  } else {
    const env = doc;
    const field = ["payload", "receipt", "claims", "data"].find((f) => env[f] !== undefined);
    receipt = field ? (isObj(env[field]) ? env[field] : null) : Object.fromEntries(Object.entries(env).filter(([k]) => !["signature", "sig", "public_key", "public_key_jwk", "jwks"].includes(k)));
    checks.push(check(label + "payload_object", isObj(receipt), isObj(receipt) ? "signed payload is a JSON object" : "signed payload must be a JSON object"));
    receiptKid = receipt && typeof (receipt.kid ?? receipt.key_id) === "string" ? (receipt.kid ?? receipt.key_id) : typeof (env.kid ?? env.key_id) === "string" ? (env.kid ?? env.key_id) : null;
    const sel = selectKey(ks, kid);
    checks.push(...sel.checks.map((c) => ({ ...c, id: label + c.id })));
    const alg = env.alg ?? env.algorithm ?? null;
    if (alg !== null) {
      const okAlg = /^(ed25519|eddsa)$/i.test(String(alg));
      checks.push(check(label + "alg", okAlg, okAlg ? "alg " + alg : "alg must be Ed25519 or EdDSA, got " + JSON.stringify(alg)));
    }
    const sig = decodeSignature(env.signature ?? env.sig);
    if (!sig) checks.push(check(label + "signature", false, "signature must be a 64-byte Ed25519 signature in base64, base64url, or hex"));
    else if (!sel.entry || !receipt) checks.push(check(label + "signature", false, "signature not checked: no matching key or payload"));
    else {
      const ok = crypto.verify(null, Buffer.from(canonicalJson(receipt), "utf8"), sel.entry.key, sig);
      checks.push(check(label + "signature", ok, ok ? "Ed25519 signature valid over canonical JSON payload" : "Ed25519 signature invalid over canonical JSON payload"));
    }
    if (sel.entry) base.keyId = sel.entry.kid ?? sel.entry.thumbprintKid;
  }

  if (headerKid && receiptKid && headerKid !== receiptKid) checks.push(check(label + "kid_consistency", false, "JWS header kid " + headerKid + " differs from receipt kid " + receiptKid));
  else if (headerKid && receiptKid) checks.push(check(label + "kid_consistency", true, "JWS header kid matches receipt kid"));

  if (receipt) {
    base.issuedAt = timeChecks(checks, receipt, nowMs, label) ?? null;
    payloadChecks(checks, receipt, payload, label);
    base.receiptId = receipt.receipt_id ?? receipt.id ?? receipt.batch_id ?? null;
    base.receiptVerdict = typeof receipt.verdict === "string" ? receipt.verdict : null;
  }
  const ok = checks.length > 0 && checks.every((c) => c.ok);
  return { ...base, ok, verdict: ok ? "VALID" : "INVALID", checks, receipt };
}
