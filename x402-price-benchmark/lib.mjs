// x402-price-benchmark core library. Node 22 built-ins only.
// Read-only: sends one unpaid request to an x402 endpoint (or reads a saved 402 fixture
// or a direct atomic amount), extracts the exact Base USDC atomic quote, and benchmarks
// it against December 2026 Bazaar reference percentiles or live catalog percentiles.

import { readFile } from "node:fs/promises";

export const VERSION = "1.0.0";
export const TOOL = "x402-price-benchmark";

export const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
export const BASE_USDC_DISPLAY = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const TREASURY = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";
export const USDC_DECIMALS = 6;
export const BASE_NETWORKS = Object.freeze(["base", "eip155:8453"]);
export const CATEGORIES = Object.freeze(["all", "audit", "data", "inference", "compute"]);
export const PERCENTILE_POINTS = Object.freeze([10, 25, 50, 75, 90, 95]);
export const TIERS = Object.freeze(["BUDGET", "COMPETITIVE", "PREMIUM", "OUTLIER"]);
export const BUILTIN_BENCHMARK_LABEL = "December 2026 Bazaar reference percentiles";

// December 2026 Bazaar reference percentiles, exact atomic USDC integers (6 decimals).
export const BUILTIN_BENCHMARKS = Object.freeze({
  all: Object.freeze({ p10: 1000n, p25: 5000n, p50: 10000n, p75: 50000n, p90: 100000n, p95: 250000n }),
  audit: Object.freeze({ p10: 10000n, p25: 25000n, p50: 50000n, p75: 100000n, p90: 250000n, p95: 500000n }),
  data: Object.freeze({ p10: 1000n, p25: 2500n, p50: 10000n, p75: 25000n, p90: 50000n, p95: 100000n }),
  inference: Object.freeze({ p10: 5000n, p25: 10000n, p50: 25000n, p75: 75000n, p90: 200000n, p95: 500000n }),
  compute: Object.freeze({ p10: 10000n, p25: 50000n, p50: 100000n, p75: 250000n, p90: 500000n, p95: 1000000n }),
});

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

// ---------- addresses ----------

const EVM_RE = /^0x[0-9a-fA-F]{40}$/;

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

// ---------- keccak-256 for the EIP-55 checksum ----------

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

// ---------- decoding ----------

function parseJsonMaybe(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "object") return v;
  if (typeof v !== "string" || !v.trim()) return null;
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

function lowerHeaders(headers) {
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
    body: parseJsonMaybe(raw.body) ?? (isObj(raw.body) ? raw.body : null),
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

async function doFetch(u, { method, timeoutMs, headers, body }, label) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(u, { method, redirect: "manual", signal: ctrl.signal, headers, body });
    return { status: res.status, headers: res.headers, text: await res.text() };
  } catch (e) {
    throw new UsageError(label + " request to " + u.toString() + " failed: " + (e.name === "AbortError" ? "timeout" : (e.cause?.code || e.message)));
  } finally {
    clearTimeout(timer);
  }
}

export async function probeEndpoint(url, { method = "GET", timeoutMs = 15000 } = {}) {
  let u;
  try { u = new URL(url); } catch { throw new UsageError("invalid url: " + url); }
  assertAllowedUrl(u, "url");
  const headers = { accept: "application/json", "user-agent": TOOL + "/" + VERSION, "x-pilot-qa": "1" };
  let body;
  if (method === "POST") { headers["content-type"] = "application/json"; body = "{}"; }
  const res = await doFetch(u, { method, timeoutMs, headers, body }, "endpoint");
  return { status: res.status, headers: lowerHeaders(res.headers), body: parseJsonMaybe(res.text), url: u.toString() };
}

export async function readJsonSource(src, label, timeoutMs = 15000) {
  let text;
  if (/^https?:\/\//i.test(src)) {
    let u;
    try { u = new URL(src); } catch { throw new UsageError("invalid " + label + " url: " + src); }
    assertAllowedUrl(u, label);
    const res = await doFetch(u, { method: "GET", timeoutMs, headers: { accept: "application/json", "user-agent": TOOL + "/" + VERSION } }, label);
    text = res.text;
    if (res.status < 200 || res.status >= 300) throw new UsageError(label + " " + src + " returned HTTP " + res.status);
  } else {
    try { text = await readFile(src, "utf8"); } catch (e) { throw new UsageError("cannot read " + label + " " + src + ": " + e.message); }
  }
  try { return JSON.parse(text); } catch { throw new UsageError(label + " " + src + " is not valid JSON"); }
}

// ---------- quote extraction ----------

function offerAmount(o) {
  for (const k of ["amount", "maxAmountRequired", "max_amount_required"]) {
    if (o[k] !== undefined && o[k] !== null) return atomicToBigInt(o[k]);
  }
  return null;
}

const isBaseUsdcAsset = (a) => typeof a === "string" && a.trim().toLowerCase() === BASE_USDC;
const isBaseNetwork = (n) => typeof n === "string" && BASE_NETWORKS.includes(n.trim().toLowerCase());

// Returns { quote } or { error } for a captured 402 response.
export function extractQuote(capture) {
  const errors = [];
  if (capture.status !== 402) {
    return { error: "endpoint returned HTTP " + capture.status + " instead of HTTP 402", code: "PB-402-STATUS" };
  }
  const sources = [];
  const headerName = capture.headers["payment-required"] !== undefined ? "payment-required"
    : capture.headers["x-payment-required"] !== undefined ? "x-payment-required" : null;
  if (headerName) {
    const dec = decodeBase64Json(capture.headers[headerName]);
    if (dec.ok) sources.push({ label: "v2 " + headerName.toUpperCase() + " header", doc: dec.json });
    else errors.push(headerName.toUpperCase() + " header could not be decoded: " + dec.error);
  }
  if (isObj(capture.body)) sources.push({ label: "v" + (capture.body.x402Version ?? 1) + " JSON body", doc: capture.body });
  if (!sources.length) {
    return { error: "HTTP 402 response has no decodable x402 challenge" + (errors.length ? " (" + errors.join("; ") + ")" : ""), code: "PB-402-QUOTE" };
  }
  const skipped = [];
  for (const src of sources) {
    const accepts = Array.isArray(src.doc.accepts) ? src.doc.accepts.filter(isObj) : [];
    for (const o of accepts) {
      const scheme = typeof o.scheme === "string" ? o.scheme.toLowerCase() : "exact";
      if (scheme !== "exact") { skipped.push(src.label + ": scheme " + o.scheme); continue; }
      if (!isBaseUsdcAsset(o.asset)) { skipped.push(src.label + ": asset " + (o.asset ?? "missing")); continue; }
      if (!isBaseNetwork(o.network)) { skipped.push(src.label + ": network " + (o.network ?? "missing")); continue; }
      const atomic = offerAmount(o);
      if (atomic === null) return { error: src.label + " Base USDC offer has no valid atomic amount", code: "PB-402-QUOTE" };
      return {
        quote: {
          atomic,
          asset: String(o.asset),
          network: String(o.network),
          payTo: o.payTo ?? o.pay_to ?? null,
          scheme,
          x402Version: src.doc.x402Version ?? null,
          decodedFrom: src.label,
        },
      };
    }
  }
  return {
    error: "no exact-scheme Base USDC offer (asset " + BASE_USDC_DISPLAY + ", network base or eip155:8453) in the 402 challenge"
      + (skipped.length ? "; skipped " + skipped.join(", ") : "") + (errors.length ? "; " + errors.join("; ") : ""),
    code: "PB-402-QUOTE",
  };
}

// ---------- catalog percentiles ----------

function catalogEntries(doc) {
  if (Array.isArray(doc)) return doc;
  if (isObj(doc)) {
    for (const k of ["items", "resources", "data", "entries", "listings", "results"]) {
      if (Array.isArray(doc[k])) return doc[k];
    }
    if (Array.isArray(doc.accepts) || doc.amount !== undefined || doc.maxAmountRequired !== undefined) return [doc];
  }
  throw new UsageError("catalog must be a JSON array of Bazaar entries or an object with an items[] array");
}

function entryAmount(entry) {
  if (typeof entry === "number" || typeof entry === "string") return catalogScalar(entry);
  if (!isObj(entry)) return null;
  const accepts = Array.isArray(entry.accepts) ? entry.accepts.filter(isObj) : null;
  if (accepts) {
    for (const o of accepts) {
      const scheme = typeof o.scheme === "string" ? o.scheme.toLowerCase() : "exact";
      if (scheme !== "exact") continue;
      if (o.asset !== undefined && !isBaseUsdcAsset(o.asset)) continue;
      if (o.network !== undefined && !isBaseNetwork(o.network)) continue;
      const a = offerAmount(o);
      if (a !== null && a > 0n) return a;
    }
    return null;
  }
  for (const k of ["amount", "maxAmountRequired", "priceAtomic", "atomicAmount"]) {
    if (entry[k] !== undefined) { const a = atomicToBigInt(entry[k]); if (a !== null && a > 0n) return a; }
  }
  for (const k of ["priceUsdc", "price_usdc", "usdc"]) {
    if (entry[k] !== undefined) { const a = usdcToAtomic(entry[k]); if (a !== null && a > 0n) return a; }
  }
  return null;
}

function catalogScalar(v) {
  if (typeof v === "string" && v.includes(".")) { const a = usdcToAtomic(v); return a !== null && a > 0n ? a : null; }
  const a = atomicToBigInt(v);
  return a !== null && a > 0n ? a : null;
}

// Linear-interpolation percentile (inclusive, same as numpy default) rounded half up to atomic units.
export function percentileOf(sorted, p) {
  const n = sorted.length;
  if (n === 1) return sorted[0];
  const num = BigInt(n - 1) * BigInt(p);
  const lo = Number(num / 100n);
  const rem = num % 100n;
  const a = sorted[lo];
  if (rem === 0n || lo + 1 >= n) return a;
  const b = sorted[lo + 1];
  return a + ((b - a) * rem + 50n) / 100n;
}

export function computeCatalogBenchmarks(doc) {
  const entries = catalogEntries(doc);
  const amounts = [];
  for (const e of entries) { const a = entryAmount(e); if (a !== null) amounts.push(a); }
  if (!amounts.length) throw new UsageError("catalog has no Base USDC priced entries to compute percentiles from");
  amounts.sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  const table = {};
  for (const p of PERCENTILE_POINTS) table["p" + p] = percentileOf(amounts, p);
  return { table, sampleSize: amounts.length, entryCount: entries.length, min: amounts[0], max: amounts[amounts.length - 1] };
}

// ---------- ranking ----------

export function percentileRank(atomic, t) {
  const pts = [[0n, 0], ...PERCENTILE_POINTS.map((p) => [t["p" + p], p])];
  if (atomic <= 0n) return 0;
  for (let i = 1; i < pts.length; i++) {
    const [a0, r0] = pts[i - 1];
    const [a1, r1] = pts[i];
    if (atomic <= a1) {
      if (a1 === a0) return r1;
      const frac = Number(((atomic - a0) * 10000n) / (a1 - a0)) / 10000;
      return round2(r0 + (r1 - r0) * frac);
    }
  }
  const p95 = t.p95;
  if (p95 <= 0n) return 100;
  const extra = Number(((atomic - p95) * 10000n) / p95) / 10000;
  return round2(Math.min(100, 95 + 5 * extra));
}

const round2 = (x) => Math.round(x * 100) / 100;

export function classifyTier(atomic, t) {
  if (atomic <= t.p25) return "BUDGET";
  if (atomic <= t.p75) return "COMPETITIVE";
  if (atomic <= t.p90) return "PREMIUM";
  return "OUTLIER";
}

// ---------- benchmark ----------

export function benchmarkQuote(quote, { category = "all", table, benchmarkSource, catalogInfo = null, maxPercentile = null, maxUsdcAtomic = null, source, mode }) {
  const findings = [];
  const fail = (code, message) => findings.push({ code, level: "fail", message });
  let payToCheck = null;
  if (quote.payTo !== undefined) {
    payToCheck = checkPayTo(quote.payTo);
    if (!payToCheck.ok) fail("PB-PAYTO", payToCheck.reason);
  }
  if (quote.invalid) fail(quote.invalidCode || "PB-402-QUOTE", quote.invalid);

  const valid = !quote.invalid && quote.atomic !== null && quote.atomic !== undefined;
  const atomic = valid ? quote.atomic : null;
  const rank = valid ? percentileRank(atomic, table) : null;
  const tier = valid ? classifyTier(atomic, table) : null;
  if (valid && tier === "OUTLIER") fail("PB-OUTLIER", "quote " + atomicToUsdc(atomic) + " USDC is above the p90 benchmark " + atomicToUsdc(table.p90) + " USDC");
  const caps = { maxPercentile, maxUsdcAtomic: maxUsdcAtomic === null ? null : maxUsdcAtomic.toString(), maxUsdc: maxUsdcAtomic === null ? null : atomicToUsdc(maxUsdcAtomic) };
  if (valid && maxPercentile !== null && rank > maxPercentile) fail("PB-MAX-PERCENTILE", "estimated percentile " + rank + " is above --max-percentile " + maxPercentile);
  if (valid && maxUsdcAtomic !== null && atomic > maxUsdcAtomic) fail("PB-MAX-USDC", "quote " + atomicToUsdc(atomic) + " USDC is above --max-usdc " + atomicToUsdc(maxUsdcAtomic) + " USDC");

  const exitCode = findings.length ? 1 : 0;
  const percentiles = {};
  for (const p of PERCENTILE_POINTS) percentiles["p" + p] = { atomic: table["p" + p].toString(), usdc: atomicToUsdc(table["p" + p]) };
  return {
    tool: TOOL,
    version: VERSION,
    verdict: exitCode === 0 ? "PASS" : "FAIL",
    exitCode,
    mode,
    source,
    category,
    readOnly: true,
    paymentHeadersSent: false,
    quote: valid ? {
      atomic: atomic.toString(),
      usdc: atomicToUsdc(atomic),
      asset: quote.asset ?? BASE_USDC_DISPLAY,
      network: quote.network ?? null,
      payTo: quote.payTo ?? null,
      payToIsTreasury: typeof quote.payTo === "string" ? quote.payTo.toLowerCase() === TREASURY.toLowerCase() : null,
      x402Version: quote.x402Version ?? null,
      decodedFrom: quote.decodedFrom ?? "direct atomic amount",
      httpStatus: quote.httpStatus ?? null,
    } : {
      atomic: null, usdc: null, asset: quote.asset ?? null, network: quote.network ?? null, payTo: quote.payTo ?? null,
      x402Version: quote.x402Version ?? null, decodedFrom: quote.decodedFrom ?? null, httpStatus: quote.httpStatus ?? null,
    },
    benchmark: {
      label: benchmarkSource === "builtin" ? BUILTIN_BENCHMARK_LABEL : "Live catalog percentiles",
      source: benchmarkSource,
      sampleSize: catalogInfo ? catalogInfo.sampleSize : null,
      percentiles,
    },
    percentileRank: rank,
    tier,
    caps,
    findings,
  };
}

export function formatText(r) {
  const L = [];
  L.push(TOOL + " " + VERSION + ": " + r.verdict + " (exit " + r.exitCode + ")");
  L.push("source: " + r.source);
  if (r.quote.atomic !== null) {
    L.push("quote: " + r.quote.atomic + " atomic = " + r.quote.usdc + " USDC" + (r.quote.network ? " on " + r.quote.network : "") + " (" + r.quote.decodedFrom + ")");
    if (r.quote.payTo) L.push("payTo: " + r.quote.payTo + (r.quote.payToIsTreasury ? " (treasury)" : ""));
  }
  L.push("benchmark: " + r.benchmark.label + ", category " + r.category + (r.benchmark.sampleSize !== null ? ", sample " + r.benchmark.sampleSize : ""));
  L.push("  " + PERCENTILE_POINTS.map((p) => "p" + p + "=" + r.benchmark.percentiles["p" + p].usdc).join("  ") + " USDC");
  if (r.tier) L.push("tier: " + r.tier + ", estimated percentile " + r.percentileRank);
  for (const f of r.findings) L.push("FAIL " + f.code + ": " + f.message);
  return L.join("\n");
}
