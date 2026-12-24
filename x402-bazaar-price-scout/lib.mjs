// x402-bazaar-price-scout core library. Node 22 built-ins only.
// Read-only price scout: sends one unpaid request per x402 endpoint, decodes the
// v1 JSON body and the v2 PAYMENT-REQUIRED header, checks parity, payTo, asset,
// and network, and compares each quote with the market floor (default 1000 atomic Base USDC).

import { readFile } from "node:fs/promises";

export const VERSION = "1.0.0";
export const TOOL = "x402-bazaar-price-scout";

export const MARKET_FLOOR_ATOMIC = 1000n; // 0.001000 USDC
export const BASE_USDC_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const TREASURY = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";
export const USDC_DECIMALS = 6;
export const BASE_NETWORKS = Object.freeze(["base", "eip155:8453"]);
export const TIERS = Object.freeze(["AT_FLOOR", "COMPETITIVE", "PREMIUM", "OVERPRICED"]);
export const SORT_KEYS = Object.freeze(["price", "multiple", "url"]);

export class UsageError extends Error {}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const lc = (v) => (typeof v === "string" ? v.trim().toLowerCase() : v);

// ---------- amounts ----------

export function atomicToBigInt(v) {
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  if (typeof v === "bigint") return v >= 0n ? v : null;
  if (typeof v !== "string") return null;
  const s = v.trim();
  return /^\d+$/.test(s) ? BigInt(s) : null;
}

// Exact 6-decimal USDC string, for example 20000 -> "0.020000".
export function atomicToUsdcFixed(a) {
  const base = 10n ** BigInt(USDC_DECIMALS);
  return (a / base).toString() + "." + (a % base).toString().padStart(USDC_DECIMALS, "0");
}

// Short USDC string with trailing zeros trimmed, at least the integer part.
export function atomicToUsdc(a) {
  return atomicToUsdcFixed(a).replace(/\.?0+$/, "");
}

// Parses a positive decimal multiple such as "1", "2.5", or "0.5" into { num, den }.
export function parseMultiple(v) {
  const m = /^\+?(\d+)(?:\.(\d+))?$/.exec(String(v).trim());
  if (!m) return null;
  const frac = m[2] || "";
  if (frac.length > 9) return null;
  const den = 10n ** BigInt(frac.length);
  const num = BigInt(m[1]) * den + BigInt(frac || "0");
  if (num === 0n) return null;
  return { num, den, text: String(v).trim() };
}

// Exact ratio atomic / floor with up to 3 decimals, trailing zeros trimmed, at least 1 decimal.
export function formatMultiple(atomic, floor = MARKET_FLOOR_ATOMIC) {
  const scaled = (atomic * 1000n) / floor;
  const whole = scaled / 1000n;
  let frac = (scaled % 1000n).toString().padStart(3, "0").replace(/0+$/, "");
  if (frac.length === 0) frac = "0";
  return whole.toString() + "." + frac;
}

export function classifyTier(atomic, floor = MARKET_FLOOR_ATOMIC) {
  if (atomic <= floor) return "AT_FLOOR";
  if (atomic <= floor * 10n) return "COMPETITIVE";
  if (atomic <= floor * 50n) return "PREMIUM";
  return "OVERPRICED";
}

// atomic / floor <= num / den, exact BigInt comparison.
export function withinMultiple(atomic, floor, mult) {
  return atomic * mult.den <= floor * mult.num;
}

// ---------- addresses and EIP-55 checksum ----------

const EVM_RE = /^0x[0-9a-fA-F]{40}$/;

const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const KECCAK_ROT = [
  [0, 36, 3, 41, 18],
  [1, 44, 10, 45, 2],
  [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56],
  [27, 20, 39, 8, 14],
];
const MASK64 = (1n << 64n) - 1n;
const rotl64 = (x, n) => (n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & MASK64);

function keccakF(s) {
  for (let round = 0; round < 24; round++) {
    const c = [0, 1, 2, 3, 4].map((x) => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20]);
    for (let x = 0; x < 5; x++) {
      const d = c[(x + 4) % 5] ^ rotl64(c[(x + 1) % 5], 1);
      for (let y = 0; y < 5; y++) s[x + 5 * y] ^= d;
    }
    const b = new Array(25);
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl64(s[x + 5 * y], KECCAK_ROT[x][y]);
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) s[x + 5 * y] = b[x + 5 * y] ^ (~b[((x + 1) % 5) + 5 * y] & MASK64 & b[((x + 2) % 5) + 5 * y]);
    }
    s[0] ^= KECCAK_RC[round];
  }
}

export function keccak256(bytes) {
  const rate = 136;
  const s = new Array(25).fill(0n);
  const msg = Uint8Array.from(bytes);
  const padLen = rate - (msg.length % rate);
  const padded = new Uint8Array(msg.length + padLen);
  padded.set(msg);
  padded[msg.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let j = 7; j >= 0; j--) lane = (lane << 8n) | BigInt(padded[off + i * 8 + j]);
      s[i] ^= lane;
    }
    keccakF(s);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    let lane = s[i];
    for (let j = 0; j < 8; j++) { out[i * 8 + j] = Number(lane & 0xffn); lane >>= 8n; }
  }
  return out;
}

export function toChecksumAddress(addr) {
  const lower = addr.toLowerCase().replace(/^0x/, "");
  const hash = Buffer.from(keccak256(Buffer.from(lower, "ascii"))).toString("hex");
  let out = "0x";
  for (let i = 0; i < lower.length; i++) out += parseInt(hash[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i];
  return out;
}

export function checkPayTo(value) {
  if (typeof value !== "string" || value.trim() === "") return { ok: false, reason: "payTo is missing" };
  const addr = value.trim();
  if (!EVM_RE.test(addr)) return { ok: false, reason: "payTo " + addr + " is not a 0x-prefixed 40-hex EVM address" };
  const hex = addr.toLowerCase().slice(2);
  if (/^0+$/.test(hex)) return { ok: false, reason: "payTo " + addr + " is the zero address placeholder" };
  if (/^f+$/.test(hex)) return { ok: false, reason: "payTo " + addr + " is a burn address placeholder" };
  if (hex.startsWith("0000")) return { ok: false, reason: "payTo " + addr + " is a 0x0000 placeholder address" };
  if (hex.startsWith("742d")) return { ok: false, reason: "payTo " + addr + " is a 0x742d example placeholder address" };
  const body = addr.slice(2);
  const mixed = /[a-f]/.test(body) && /[A-F]/.test(body);
  if (mixed && toChecksumAddress(addr) !== addr) {
    return { ok: false, reason: "payTo " + addr + " fails the EIP-55 checksum (expected " + toChecksumAddress(addr) + ")" };
  }
  return { ok: true, reason: null };
}

// ---------- decoding ----------

function parseJsonMaybe(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "object") return v;
  if (typeof v !== "string") return null;
  try { return JSON.parse(v); } catch { return null; }
}

export function decodeBase64Json(value) {
  if (typeof value !== "string" || !value.trim()) return { ok: false, error: "empty header" };
  const t = value.trim().replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(t)) return { ok: false, error: "header is not base64" };
  try {
    const json = JSON.parse(Buffer.from(t, "base64").toString("utf8"));
    if (!isObj(json)) return { ok: false, error: "header JSON is not an object" };
    return { ok: true, json };
  } catch {
    return { ok: false, error: "header is not base64 JSON" };
  }
}

export function lowerHeaders(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === "function" && typeof headers.get === "function") {
    headers.forEach((v, k) => { out[String(k).toLowerCase()] = v; });
    return out;
  }
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
  return out;
}

// ---------- network I/O (read-only, unpaid) ----------

export function validateUrl(url) {
  let u;
  try { u = new URL(url); } catch { throw new UsageError("invalid url: " + url); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    throw new UsageError("url must use https (http is accepted for localhost only): " + url);
  }
  return u;
}

// One unpaid probe. Network failures return a capture with status 0 and an error string.
export async function probeEndpoint(url, { method = "GET", timeoutMs = 15000 } = {}) {
  const u = validateUrl(url);
  const headers = { accept: "application/json", "user-agent": TOOL + "/" + VERSION, "x-pilot-qa": "1" };
  let body;
  if (method === "POST") { headers["content-type"] = "application/json"; body = "{}"; }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(u, { method, redirect: "manual", signal: ctrl.signal, headers, body });
    const text = await res.text();
    return { status: res.status, headers: lowerHeaders(res.headers), body: parseJsonMaybe(text), url: u.toString(), elapsedMs: Date.now() - started, error: null };
  } catch (e) {
    const reason = e.name === "AbortError" ? "timeout after " + timeoutMs + " ms" : (e.cause?.code || e.message);
    return { status: 0, headers: {}, body: null, url: u.toString(), elapsedMs: Date.now() - started, error: "request failed: " + reason };
  } finally {
    clearTimeout(timer);
  }
}

export async function readUrlsFile(src) {
  let text;
  try { text = await readFile(src, "utf8"); } catch (e) { throw new UsageError("cannot read urls file " + src + ": " + e.message); }
  const trimmed = text.trim();
  if (trimmed.startsWith("[")) {
    let arr;
    try { arr = JSON.parse(trimmed); } catch { throw new UsageError("urls file " + src + " is not a valid JSON array"); }
    if (!Array.isArray(arr) || !arr.every((x) => typeof x === "string")) throw new UsageError("urls file " + src + " must be a JSON array of URL strings");
    return arr.map((s) => s.trim()).filter(Boolean);
  }
  return text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
}

// ---------- challenge extraction ----------

function offerAmount(o) {
  for (const k of ["amount", "maxAmountRequired", "max_amount_required"]) {
    if (o[k] !== undefined && o[k] !== null) return { raw: o[k], atomic: atomicToBigInt(o[k]) };
  }
  return { raw: undefined, atomic: null };
}

export function normalizeNetwork(n) {
  if (typeof n !== "string") return null;
  const s = n.trim().toLowerCase();
  return s === "base" || s === "base-mainnet" ? "eip155:8453" : s;
}

function summarizeOffer(o, doc) {
  const amt = offerAmount(o);
  return {
    scheme: typeof o.scheme === "string" ? o.scheme : "exact",
    network: o.network ?? null,
    networkNormalized: normalizeNetwork(o.network),
    amount: amt.atomic === null ? null : amt.atomic.toString(),
    amountRaw: amt.raw ?? null,
    asset: typeof o.asset === "string" ? o.asset : (o.asset ?? null),
    payTo: o.payTo ?? o.pay_to ?? null,
    facilitator: o.facilitator ?? o.facilitatorUrl ?? o.facilitator_url ?? doc.facilitator ?? doc.facilitatorUrl ?? null,
    maxTimeoutSeconds: o.maxTimeoutSeconds ?? null,
  };
}

// Picks the exact-scheme offer, preferring one on Base; falls back to the first offer.
function pickOffer(doc) {
  const accepts = Array.isArray(doc.accepts) ? doc.accepts.filter(isObj) : [];
  if (!accepts.length) return null;
  const exact = accepts.filter((o) => (typeof o.scheme === "string" ? o.scheme.toLowerCase() : "exact") === "exact");
  const pool = exact.length ? exact : accepts;
  return pool.find((o) => normalizeNetwork(o.network) === "eip155:8453") || pool[0];
}

function findBuyUrl(docs) {
  for (const d of docs) {
    if (!isObj(d)) continue;
    const direct = d.buy_url ?? d.buyUrl;
    if (typeof direct === "string" && direct) return { buyUrl: direct, currency: d.currency ?? null };
    for (const k of ["stripe_options", "stripeOptions", "stripe", "card_options"]) {
      const s = d[k];
      if (isObj(s)) {
        const u = s.buy_url ?? s.buyUrl ?? s.url ?? s.checkout_url;
        if (typeof u === "string" && u) return { buyUrl: u, currency: s.currency ?? "USD" };
      }
    }
  }
  return null;
}

export function extractChallenges(capture) {
  const out = { v1: null, v2: null, errors: [], headerPresent: false, bodyPresent: false, headerDoc: null };
  const headerName = capture.headers["payment-required"] !== undefined ? "payment-required"
    : capture.headers["x-payment-required"] !== undefined ? "x-payment-required" : null;
  if (headerName) {
    out.headerPresent = true;
    const dec = decodeBase64Json(capture.headers[headerName]);
    if (!dec.ok) out.errors.push(headerName.toUpperCase() + " header could not be decoded: " + dec.error);
    else {
      out.headerDoc = dec.json;
      const offer = pickOffer(dec.json);
      if (!offer) out.errors.push(headerName.toUpperCase() + " header has no accepts[] offer");
      else out.v2 = { version: dec.json.x402Version ?? 2, source: headerName.toUpperCase() + " header", ...summarizeOffer(offer, dec.json) };
    }
  }
  if (isObj(capture.body)) {
    out.bodyPresent = Array.isArray(capture.body.accepts);
    const offer = pickOffer(capture.body);
    if (offer) out.v1 = { version: capture.body.x402Version ?? 1, source: "JSON body", ...summarizeOffer(offer, capture.body) };
    else if (out.bodyPresent) out.errors.push("JSON body accepts[] is empty");
  }
  out.stripeFallback = findBuyUrl([capture.body, out.headerDoc]);
  return out;
}

// ---------- per-endpoint evaluation ----------

export function evaluateEndpoint(capture, { floor = MARKET_FLOOR_ATOMIC, maxMultiple = null } = {}) {
  const issues = [];
  const ch = extractChallenges(capture);
  const result = {
    url: capture.url,
    httpStatus: capture.status,
    quoted: false,
    ok: false,
    atomicAmount: null,
    usdcAmount: null,
    multiple: null,
    tier: null,
    network: null,
    asset: null,
    payTo: null,
    payToIsTreasury: false,
    facilitator: null,
    stripeFallback: ch.stripeFallback ? { buyUrl: ch.stripeFallback.buyUrl, currency: ch.stripeFallback.currency ?? "USD" } : null,
    v1: ch.v1,
    v2: ch.v2,
    parity: { compared: false, match: null, mismatches: [] },
    issues,
  };
  if (capture.error) { issues.push(capture.error); return result; }
  if (capture.status !== 402) {
    issues.push("endpoint returned HTTP " + capture.status + " instead of HTTP 402");
    return result;
  }
  const primary = ch.v2 ?? ch.v1;
  if (!primary) {
    issues.push("HTTP 402 response carries no x402 quote in the JSON body accepts[] or the PAYMENT-REQUIRED header"
      + (ch.errors.length ? " (" + ch.errors.join("; ") + ")" : ""));
    return result;
  }
  issues.push(...ch.errors);

  if (ch.v1 && ch.v2) {
    result.parity.compared = true;
    const m = result.parity.mismatches;
    if (ch.v1.amount === null || ch.v2.amount === null) m.push("amount is missing or not an atomic integer (v1 " + JSON.stringify(ch.v1.amountRaw) + ", v2 " + JSON.stringify(ch.v2.amountRaw) + ")");
    else if (ch.v1.amount !== ch.v2.amount) m.push("amount differs: v1 " + ch.v1.amount + " vs v2 " + ch.v2.amount);
    if (lc(ch.v1.payTo) !== lc(ch.v2.payTo)) m.push("payTo differs: v1 " + ch.v1.payTo + " vs v2 " + ch.v2.payTo);
    if (lc(ch.v1.asset) !== lc(ch.v2.asset)) m.push("asset differs: v1 " + ch.v1.asset + " vs v2 " + ch.v2.asset);
    if (ch.v1.networkNormalized !== ch.v2.networkNormalized) m.push("network differs: v1 " + ch.v1.network + " vs v2 " + ch.v2.network);
    if (lc(ch.v1.scheme) !== lc(ch.v2.scheme)) m.push("scheme differs: v1 " + ch.v1.scheme + " vs v2 " + ch.v2.scheme);
    result.parity.match = m.length === 0;
    if (m.length) issues.push("v1 body and v2 header disagree: " + m.join("; "));
  }

  const offers = [ch.v1 && { side: "v1", ...ch.v1 }, ch.v2 && { side: "v2", ...ch.v2 }].filter(Boolean);
  for (const o of offers) {
    const c = checkPayTo(o.payTo);
    if (!c.ok) issues.push(o.side + ": " + c.reason);
    if (lc(o.asset) !== lc(BASE_USDC_ASSET)) issues.push(o.side + ": asset " + (o.asset ?? "missing") + " is not Base USDC " + BASE_USDC_ASSET);
    if (o.networkNormalized !== "eip155:8453") issues.push(o.side + ": network " + (o.network ?? "missing") + " is not Base (base or eip155:8453)");
    if (lc(o.scheme) !== "exact") issues.push(o.side + ": scheme " + o.scheme + " is not exact");
    if (o.amount === null) issues.push(o.side + ": amount " + JSON.stringify(o.amountRaw) + " is not an atomic integer");
  }

  result.network = primary.network;
  result.asset = primary.asset;
  result.payTo = primary.payTo;
  result.payToIsTreasury = typeof primary.payTo === "string" && lc(primary.payTo) === lc(TREASURY);
  result.facilitator = ch.v2?.facilitator ?? ch.v1?.facilitator ?? null;

  const atomic = primary.amount === null ? null : BigInt(primary.amount);
  if (atomic !== null) {
    result.quoted = true;
    result.atomicAmount = atomic.toString();
    result.usdcAmount = atomicToUsdcFixed(atomic);
    result.multiple = formatMultiple(atomic, floor);
    result.tier = classifyTier(atomic, floor);
    if (maxMultiple && !withinMultiple(atomic, floor, maxMultiple)) {
      issues.push("quote " + result.multiple + "x of the " + floor + " atomic floor is above --max-multiple " + maxMultiple.text);
      result.overMaxMultiple = true;
    }
  }
  result.overMaxMultiple = result.overMaxMultiple ?? false;
  result.ok = issues.length === 0 && result.quoted;
  return result;
}

// ---------- fleet ----------

export function medianAtomic(sorted) {
  const n = sorted.length;
  if (n === 0) return null;
  if (n % 2 === 1) return sorted[(n - 1) / 2].toString();
  const sum = sorted[n / 2 - 1] + sorted[n / 2];
  return sum % 2n === 0n ? (sum / 2n).toString() : (sum / 2n).toString() + ".5";
}

const bigOf = (r) => (r.atomicAmount === null ? null : BigInt(r.atomicAmount));

export function sortResults(results, key = "price") {
  const idx = new Map(results.map((r, i) => [r, i]));
  return [...results].sort((a, b) => {
    if (key === "url") return a.url < b.url ? -1 : a.url > b.url ? 1 : 0;
    const x = bigOf(a), y = bigOf(b);
    if (x === null && y === null) return idx.get(a) - idx.get(b);
    if (x === null) return 1;
    if (y === null) return -1;
    if (x !== y) return x < y ? -1 : 1;
    return idx.get(a) - idx.get(b);
  });
}

export async function scoutFleet(urls, { method = "GET", timeoutMs = 15000, floor = MARKET_FLOOR_ATOMIC, maxMultiple = null, sort = "price", concurrency = 8 } = {}) {
  const captures = new Array(urls.length);
  let next = 0;
  async function worker() {
    while (next < urls.length) {
      const i = next++;
      captures[i] = await probeEndpoint(urls[i], { method, timeoutMs });
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, worker));
  const results = captures.map((c) => evaluateEndpoint(c, { floor, maxMultiple }));
  return buildReport(results, { method, floor, maxMultiple, sort });
}

export function buildReport(results, { method = "GET", floor = MARKET_FLOOR_ATOMIC, maxMultiple = null, sort = "price" } = {}) {
  const quoted = results.filter((r) => r.quoted);
  const amounts = quoted.map(bigOf).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let cheapestUrl = null;
  if (amounts.length) cheapestUrl = quoted.find((r) => bigOf(r) === amounts[0]).url;
  const tiers = Object.fromEntries(TIERS.map((t) => [t, quoted.filter((r) => r.tier === t).length]));
  const failed = results.filter((r) => !r.ok);
  const exitCode = failed.length === 0 ? 0 : 1;
  return {
    tool: TOOL,
    version: VERSION,
    exitCode,
    verdict: exitCode === 0 ? "CLEAN" : "FLAGGED",
    readOnly: true,
    paymentHeadersSent: false,
    method,
    floor: { atomic: floor.toString(), usdc: atomicToUsdcFixed(floor), asset: BASE_USDC_ASSET, network: "eip155:8453" },
    maxMultiple: maxMultiple ? maxMultiple.text : null,
    sort,
    fleet: {
      count: results.length,
      quoted: quoted.length,
      clean: results.length - failed.length,
      minAtomic: amounts.length ? amounts[0].toString() : null,
      medianAtomic: medianAtomic(amounts),
      maxAtomic: amounts.length ? amounts[amounts.length - 1].toString() : null,
      cheapestUrl,
      tiers,
    },
    results: sortResults(results, sort),
  };
}

// ---------- text output ----------

function pad(s, n, right = false) {
  s = String(s);
  if (s.length >= n) return s;
  return right ? " ".repeat(n - s.length) + s : s + " ".repeat(n - s.length);
}

export function formatText(rep) {
  const lines = [];
  const f = rep.fleet;
  lines.push(TOOL + " " + rep.version + ": " + rep.verdict + "  " + f.clean + "/" + f.count + " clean, " + f.quoted + " quoted");
  lines.push("floor: " + rep.floor.atomic + " atomic Base USDC (" + rep.floor.usdc + " USDC)"
    + (rep.maxMultiple ? "  max multiple: " + rep.maxMultiple + "x" : "") + "  sort: " + rep.sort);
  lines.push("");
  const rows = rep.results.map((r) => [
    r.httpStatus === 0 ? "ERR" : String(r.httpStatus),
    r.atomicAmount ?? "-",
    r.usdcAmount ?? "-",
    r.multiple === null ? "-" : r.multiple + "x",
    r.tier ?? "-",
    r.ok ? "CLEAN" : "FLAGGED",
    r.url,
  ]);
  const head = ["HTTP", "ATOMIC", "USDC", "MULTIPLE", "TIER", "STATUS", "URL"];
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
  const fmt = (row) => row.map((c, i) => (i >= 1 && i <= 3 ? pad(c, w[i], true) : pad(c, w[i]))).join("  ").trimEnd();
  lines.push(fmt(head));
  for (const row of rows) lines.push(fmt(row));
  lines.push("");
  for (const r of rep.results) {
    lines.push(r.url);
    if (r.quoted) {
      lines.push("  payTo: " + r.payTo + (r.payToIsTreasury ? " (Base USDC treasury)" : "") + "  network: " + r.network);
      lines.push("  asset: " + r.asset + (r.facilitator ? "  facilitator: " + r.facilitator : ""));
      lines.push("  parity: " + (r.parity.compared ? (r.parity.match ? "v1 body and v2 header agree" : "v1 body and v2 header disagree")
        : (r.v1 ? "v1 body only" : "v2 header only")));
    }
    if (r.stripeFallback) lines.push("  card checkout (USD): " + r.stripeFallback.buyUrl);
    for (const i of r.issues) lines.push("  issue: " + i);
  }
  lines.push("");
  lines.push("fleet: count " + f.count + ", quoted " + f.quoted + ", min " + (f.minAtomic ?? "-") + ", median " + (f.medianAtomic ?? "-")
    + ", max " + (f.maxAtomic ?? "-") + " atomic USDC");
  if (f.cheapestUrl) lines.push("cheapest: " + f.cheapestUrl + " at " + f.minAtomic + " atomic USDC (" + atomicToUsdcFixed(BigInt(f.minAtomic)) + " USDC)");
  lines.push("tiers: " + TIERS.map((t) => t + " " + f.tiers[t]).join(", "));
  return lines.join("\n");
}
