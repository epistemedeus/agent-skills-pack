// x402-buyer-preflight core library. Node 22 built-ins only.
// Read-only buyer-side pre-spend gate: sends one unpaid request to an x402 endpoint
// (or reads a saved 402 fixture), decodes the v1 JSON body and the v2 PAYMENT-REQUIRED
// header, and checks parity, payTo, asset, network, facilitator, and price caps.

import { readFile } from "node:fs/promises";

export const VERSION = "1.0.0";
export const TOOL = "x402-buyer-preflight";

export const MARKET_BENCHMARK_ATOMIC = 1000n; // 0.001000 USDC
export const BASE_USDC_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const TREASURY = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";
export const USDC_DECIMALS = 6;
export const BASE_NETWORKS = Object.freeze(["base", "eip155:8453"]);
export const TRUSTED_FACILITATORS = Object.freeze([
  "https://facilitator.payai.network",
  "https://x402.org/facilitator",
  "https://api.cdp.coinbase.com/platform/v2/x402",
]);
export const RULE_IDS = Object.freeze([
  "BUY-402", "BUY-PARITY", "BUY-PAYTO", "BUY-ASSET", "BUY-FACILITATOR", "BUY-BENCHMARK",
]);

export class UsageError extends Error {}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// ---------- amounts ----------

export function atomicToBigInt(v) {
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  if (typeof v === "bigint") return v >= 0n ? v : null;
  if (typeof v !== "string") return null;
  const s = v.trim();
  return /^\d+$/.test(s) ? BigInt(s) : null;
}

export function usdcToAtomic(v) {
  if (v === null || v === undefined) return null;
  const m = /^\+?(\d+)(?:\.(\d+))?$/.exec(String(v).trim());
  if (!m) return null;
  const frac = m[2] || "";
  if (frac.length > USDC_DECIMALS) return null;
  return BigInt(m[1]) * 10n ** BigInt(USDC_DECIMALS) + BigInt(frac.padEnd(USDC_DECIMALS, "0") || "0");
}

export function atomicToUsdc(a) {
  const base = 10n ** BigInt(USDC_DECIMALS);
  const whole = a / base;
  const frac = (a % base).toString().padStart(USDC_DECIMALS, "0").replace(/0+$/, "");
  return frac ? whole + "." + frac : whole.toString();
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

// Exact ratio atomic / 1000 with up to 3 decimals, trailing zeros trimmed, at least 1 decimal.
export function formatMultiple(atomic, benchmark = MARKET_BENCHMARK_ATOMIC) {
  const scaled = (atomic * 1000n) / benchmark; // thousandths of a multiple
  const whole = scaled / 1000n;
  let frac = (scaled % 1000n).toString().padStart(3, "0").replace(/0+$/, "");
  if (frac.length === 0) frac = "0";
  return whole.toString() + "." + frac;
}

export function classifyMultiple(atomic, benchmark = MARKET_BENCHMARK_ATOMIC) {
  if (atomic <= benchmark) return "AT_BENCHMARK";
  if (atomic <= benchmark * 10n) return "MODERATE";
  if (atomic <= benchmark * 50n) return "PREMIUM";
  return "HIGH_MULTIPLE";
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

export function normalizeCapture(raw, fallbackUrl = null) {
  if (!isObj(raw)) throw new UsageError("fixture must be a JSON object");
  const looksCaptured = "status" in raw || "headers" in raw || "body" in raw;
  if (!looksCaptured) return { status: 402, headers: {}, body: raw, url: raw.url || fallbackUrl };
  return {
    status: raw.status === undefined || raw.status === null ? 402 : Number(raw.status),
    headers: lowerHeaders(raw.headers),
    body: typeof raw.body === "string" ? parseJsonMaybe(raw.body) : (raw.body ?? null),
    url: raw.url || fallbackUrl || null,
  };
}

// ---------- network I/O (read-only, unpaid) ----------

function assertAllowedUrl(u, label) {
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    throw new UsageError(label + " must use https (http is accepted for localhost only): " + u.toString());
  }
}

export async function probeEndpoint(url, { method = "GET", timeoutMs = 15000 } = {}) {
  let u;
  try { u = new URL(url); } catch { throw new UsageError("invalid url: " + url); }
  assertAllowedUrl(u, "url");
  const headers = { accept: "application/json", "user-agent": TOOL + "/" + VERSION, "x-pilot-qa": "1" };
  let body;
  if (method === "POST") { headers["content-type"] = "application/json"; body = "{}"; }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  let text;
  try {
    res = await fetch(u, { method, redirect: "manual", signal: ctrl.signal, headers, body });
    text = await res.text();
  } catch (e) {
    throw new UsageError("request to " + u.toString() + " failed: " + (e.name === "AbortError" ? "timeout" : (e.cause?.code || e.message)));
  } finally {
    clearTimeout(timer);
  }
  return { status: res.status, headers: lowerHeaders(res.headers), body: parseJsonMaybe(text), url: u.toString() };
}

export async function readJsonFile(src, label) {
  let text;
  try { text = await readFile(src, "utf8"); } catch (e) { throw new UsageError("cannot read " + label + " " + src + ": " + e.message); }
  try { return JSON.parse(text); } catch { throw new UsageError(label + " " + src + " is not valid JSON"); }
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

export function extractChallenges(capture) {
  const out = { v1: null, v2: null, errors: [], headerPresent: false, bodyPresent: false };
  const headerName = capture.headers["payment-required"] !== undefined ? "payment-required"
    : capture.headers["x-payment-required"] !== undefined ? "x-payment-required" : null;
  if (headerName) {
    out.headerPresent = true;
    const dec = decodeBase64Json(capture.headers[headerName]);
    if (!dec.ok) out.errors.push(headerName.toUpperCase() + " header could not be decoded: " + dec.error);
    else {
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
  return out;
}

// ---------- facilitator ----------

export function normalizeFacilitator(url) {
  try {
    const u = new URL(String(url).trim());
    return u.protocol.toLowerCase() + "//" + u.host.toLowerCase() + u.pathname.replace(/\/+$/, "");
  } catch { return null; }
}

export function checkFacilitator(url, allowlist) {
  let u;
  try { u = new URL(String(url).trim()); } catch { return { ok: false, reason: "facilitator " + url + " is not a valid URL" }; }
  if (u.protocol !== "https:") return { ok: false, reason: "facilitator " + url + " does not use HTTPS" };
  const norm = normalizeFacilitator(url);
  const allowed = allowlist.map(normalizeFacilitator).filter(Boolean);
  const match = allowed.some((a) => norm === a || norm.startsWith(a + "/"));
  if (!match) return { ok: false, reason: "facilitator " + url + " is not on the trusted allowlist" };
  return { ok: true, reason: null };
}

// ---------- evaluation ----------

const lc = (v) => (typeof v === "string" ? v.trim().toLowerCase() : v);

export function evaluate(capture, opts = {}) {
  const checks = [];
  const add = (id, ok, detail, extra = {}) => checks.push({ id, status: ok ? "PASS" : "FAIL", detail, ...extra });

  const ch = extractChallenges(capture);
  const statusOk = capture.status === 402;
  const bothPresent = statusOk && ch.v1 !== null && ch.v2 !== null;
  add("BUY-402", bothPresent, !statusOk
    ? "endpoint returned HTTP " + capture.status + " instead of HTTP 402"
    : bothPresent
      ? "HTTP 402 with x402 JSON body accepts[] (x402Version " + ch.v1.version + ") and PAYMENT-REQUIRED header (x402Version " + ch.v2.version + ")"
      : "HTTP 402 challenge is missing " + [ch.v1 ? null : "the v1 JSON body accepts[]", ch.v2 ? null : "the v2 PAYMENT-REQUIRED header"].filter(Boolean).join(" and ")
        + (ch.errors.length ? " (" + ch.errors.join("; ") + ")" : ""));

  const parity = { compared: false, mismatches: [] };
  if (ch.v1 && ch.v2) {
    parity.compared = true;
    const a1 = ch.v1.amount, a2 = ch.v2.amount;
    if (a1 === null || a2 === null) parity.mismatches.push("amount is missing or not an atomic integer (v1 " + JSON.stringify(ch.v1.amountRaw) + ", v2 " + JSON.stringify(ch.v2.amountRaw) + ")");
    else if (a1 !== a2) parity.mismatches.push("amount differs: v1 " + a1 + " vs v2 " + a2);
    if (lc(ch.v1.payTo) !== lc(ch.v2.payTo)) parity.mismatches.push("payTo differs: v1 " + ch.v1.payTo + " vs v2 " + ch.v2.payTo);
    if (lc(ch.v1.asset) !== lc(ch.v2.asset)) parity.mismatches.push("asset differs: v1 " + ch.v1.asset + " vs v2 " + ch.v2.asset);
    if (ch.v1.networkNormalized !== ch.v2.networkNormalized) parity.mismatches.push("network differs: v1 " + ch.v1.network + " vs v2 " + ch.v2.network);
    if (lc(ch.v1.scheme) !== lc(ch.v2.scheme)) parity.mismatches.push("scheme differs: v1 " + ch.v1.scheme + " vs v2 " + ch.v2.scheme);
    add("BUY-PARITY", parity.mismatches.length === 0, parity.mismatches.length === 0
      ? "v1 body and v2 header agree on amount, payTo, asset, and network (base equals eip155:8453)"
      : "v1 body and v2 header disagree: " + parity.mismatches.join("; "), { mismatches: parity.mismatches });
  } else {
    add("BUY-PARITY", false, "parity needs both the v1 JSON body and the v2 PAYMENT-REQUIRED header", { mismatches: [] });
  }

  const offers = [ch.v1 && { side: "v1", ...ch.v1 }, ch.v2 && { side: "v2", ...ch.v2 }].filter(Boolean);

  // payTo
  const payToProblems = [];
  const allowPayTo = (opts.allowPayTo || []).map(lc);
  for (const o of offers) {
    const c = checkPayTo(o.payTo);
    if (!c.ok) payToProblems.push(o.side + ": " + c.reason);
    else if (allowPayTo.length && !allowPayTo.includes(lc(o.payTo))) payToProblems.push(o.side + ": payTo " + o.payTo + " is not in the --allow-payto list");
  }
  if (!offers.length) payToProblems.push("no offer to read payTo from");
  const payTo = offers.length ? offers[0].payTo : null;
  add("BUY-PAYTO", payToProblems.length === 0, payToProblems.length === 0
    ? "payTo " + payTo + " is a well formed EVM address, not a placeholder" + (allowPayTo.length ? ", and is allowed" : "") + (typeof payTo === "string" && lc(payTo) === lc(TREASURY) ? " (Base USDC treasury)" : "")
    : payToProblems.join("; "));

  // asset and network
  const assetProblems = [];
  for (const o of offers) {
    if (lc(o.asset) !== lc(BASE_USDC_ASSET)) assetProblems.push(o.side + ": asset " + (o.asset ?? "missing") + " is not Base USDC " + BASE_USDC_ASSET);
    if (o.networkNormalized !== "eip155:8453") assetProblems.push(o.side + ": network " + (o.network ?? "missing") + " is not Base (base or eip155:8453)");
    if (lc(o.scheme) !== "exact") assetProblems.push(o.side + ": scheme " + o.scheme + " is not exact");
  }
  if (!offers.length) assetProblems.push("no offer to read asset from");
  add("BUY-ASSET", assetProblems.length === 0, assetProblems.length === 0
    ? "asset is Base USDC " + BASE_USDC_ASSET + " on Base" : assetProblems.join("; "));

  // facilitator
  const allowFacilitators = [...TRUSTED_FACILITATORS, ...(opts.allowFacilitator || [])];
  const facs = [...new Set(offers.map((o) => o.facilitator).filter((f) => f !== null && f !== undefined && f !== ""))];
  const facProblems = [];
  for (const f of facs) { const c = checkFacilitator(f, allowFacilitators); if (!c.ok) facProblems.push(c.reason); }
  for (const f of opts.allowFacilitator || []) {
    let ok = false;
    try { ok = new URL(f).protocol === "https:"; } catch { ok = false; }
    if (!ok) facProblems.push("--allow-facilitator " + f + " must be an HTTPS URL");
  }
  add("BUY-FACILITATOR", facProblems.length === 0, facProblems.length ? facProblems.join("; ")
    : facs.length ? "facilitator " + facs.join(", ") + " uses HTTPS and is on the trusted allowlist"
      : "challenge names no facilitator; settlement facilitator is chosen by the buyer's client from the trusted allowlist",
    { facilitators: facs, allowlist: allowFacilitators });

  // benchmark and caps
  const atomicStr = ch.v2?.amount ?? ch.v1?.amount ?? null;
  const atomic = atomicStr === null ? null : BigInt(atomicStr);
  let benchmark = null;
  const benchProblems = [];
  if (atomic === null) {
    benchProblems.push("no atomic USDC amount to benchmark");
  } else {
    benchmark = {
      quoteAtomic: atomic.toString(),
      quoteUsdc: atomicToUsdc(atomic),
      benchmarkAtomic: MARKET_BENCHMARK_ATOMIC.toString(),
      benchmarkUsdc: atomicToUsdc(MARKET_BENCHMARK_ATOMIC),
      multiple: formatMultiple(atomic),
      classification: classifyMultiple(atomic),
    };
    if (atomic === 0n) benchProblems.push("quote is 0 atomic USDC");
    if (opts.maxAtomic !== undefined && atomic > opts.maxAtomic) benchProblems.push("quote " + atomic + " atomic exceeds --max-atomic " + opts.maxAtomic);
    if (opts.maxUsdcAtomic !== undefined && atomic > opts.maxUsdcAtomic) benchProblems.push("quote " + atomicToUsdc(atomic) + " USDC exceeds --max-usdc " + atomicToUsdc(opts.maxUsdcAtomic));
    if (opts.maxMultiple && atomic * opts.maxMultiple.den > MARKET_BENCHMARK_ATOMIC * opts.maxMultiple.num) {
      benchProblems.push("quote is " + formatMultiple(atomic) + "x the 1000 atomic benchmark, above --max-benchmark-multiple " + opts.maxMultiple.text);
    }
  }
  add("BUY-BENCHMARK", benchProblems.length === 0, benchProblems.length ? benchProblems.join("; ")
    : "quote " + atomic + " atomic (" + atomicToUsdc(atomic) + " USDC) is " + benchmark.multiple + "x the 1000 atomic market benchmark, " + benchmark.classification + ", within every cap",
    { benchmark });

  const failed = checks.filter((c) => c.status === "FAIL");
  const verdict = failed.length === 0 ? "SAFE_TO_PAY" : "DO_NOT_PAY";
  return {
    tool: TOOL,
    version: VERSION,
    verdict,
    exitCode: failed.length === 0 ? 0 : 1,
    readOnly: true,
    paymentHeadersSent: false,
    source: opts.source ?? null,
    httpStatus: capture.status,
    quote: {
      atomic: atomicStr,
      usdc: atomic === null ? null : atomicToUsdc(atomic),
      payTo,
      payToIsTreasury: typeof payTo === "string" && lc(payTo) === lc(TREASURY),
      asset: ch.v2?.asset ?? ch.v1?.asset ?? null,
      network: ch.v2?.network ?? ch.v1?.network ?? null,
    },
    v1: ch.v1,
    v2: ch.v2,
    parity,
    benchmark,
    caps: {
      maxAtomic: opts.maxAtomic === undefined ? null : opts.maxAtomic.toString(),
      maxUsdc: opts.maxUsdcAtomic === undefined ? null : atomicToUsdc(opts.maxUsdcAtomic),
      maxBenchmarkMultiple: opts.maxMultiple ? opts.maxMultiple.text : null,
      allowPayTo: opts.allowPayTo || [],
    },
    checks,
    failedRules: failed.map((c) => c.id),
  };
}

export function formatText(r) {
  const lines = [];
  lines.push(TOOL + " " + r.version + ": " + r.verdict + (r.failedRules.length ? " (" + r.failedRules.join(", ") + ")" : ""));
  lines.push("source: " + r.source + "  HTTP " + r.httpStatus);
  if (r.quote.atomic !== null) {
    lines.push("quote: " + r.quote.atomic + " atomic USDC (" + r.quote.usdc + " USDC)  payTo " + r.quote.payTo);
    lines.push("asset: " + r.quote.asset + "  network: " + r.quote.network);
  }
  if (r.benchmark) lines.push("benchmark: " + r.benchmark.multiple + "x of " + r.benchmark.benchmarkAtomic + " atomic USDC, " + r.benchmark.classification);
  for (const c of r.checks) lines.push("  [" + c.status + "] " + c.id + ": " + c.detail);
  return lines.join("\n");
}
