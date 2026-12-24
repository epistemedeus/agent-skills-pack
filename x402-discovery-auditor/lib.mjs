// x402-discovery-auditor core library. Node 22 built-ins only.
// Audits a domain, a paid x402 endpoint, or a local snapshot for x402 Bazaar discovery
// readiness. Every network request is an unpaid read carrying X-Pilot-QA: 1 and no
// payment headers, so an audit never spends funds.

import { readFile, stat } from "node:fs/promises";

export const VERSION = "0.9.0";
export const TOOL = "x402-discovery-auditor";

export const BASE_USDC_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const TREASURY = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";
export const WELL_KNOWN_PATH = "/.well-known/x402";
export const MAX_ENDPOINTS = 25;
const DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";

export class UsageError extends Error {}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const lc = (v) => (typeof v === "string" ? v.trim().toLowerCase() : v);
const show = (v) => (v === undefined || v === null ? "missing" : JSON.stringify(v));

// ---------- amounts ----------

export function atomicToBigInt(v) {
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  if (typeof v === "string" && /^\d+$/.test(v.trim())) return BigInt(v.trim());
  return null;
}

export function atomicToUsdc(a) {
  const base = 1000000n;
  return (a / base).toString() + "." + (a % base).toString().padStart(6, "0");
}

// ---------- EIP-55 checksum ----------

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
  const padded = new Uint8Array(msg.length + (rate - (msg.length % rate)));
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
  if (/[a-f]/.test(body) && /[A-F]/.test(body) && toChecksumAddress(addr) !== addr) {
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

export function normalizeNetwork(n) {
  if (typeof n !== "string") return null;
  const s = n.trim().toLowerCase();
  return s === "base" || s === "base-mainnet" ? "eip155:8453" : s;
}

// ---------- network I/O (unpaid, read-only) ----------

export function validateUrl(url) {
  let u;
  try { u = new URL(url); } catch { throw new UsageError("invalid url: " + url); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    throw new UsageError("url must use https (http is accepted for localhost only): " + url);
  }
  return u;
}

export async function fetchCapture(url, { method = "GET", timeoutMs = 15000 } = {}) {
  const headers = { accept: "application/json", "user-agent": TOOL + "/" + VERSION, "x-pilot-qa": "1" };
  let body;
  if (method === "POST") { headers["content-type"] = "application/json"; body = "{}"; }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, { method, redirect: "follow", signal: ctrl.signal, headers, body });
    const text = await res.text();
    return { status: res.status, headers: lowerHeaders(res.headers), body: parseJsonMaybe(text), text, url, elapsedMs: Date.now() - started, error: null };
  } catch (e) {
    const reason = e.name === "AbortError" ? "timeout after " + timeoutMs + " ms" : (e.cause?.code || e.message);
    return { status: 0, headers: {}, body: null, text: "", url, elapsedMs: Date.now() - started, error: "request failed: " + reason };
  } finally {
    clearTimeout(timer);
  }
}

// Resolves the CLI target into a mode: live domain, live paid endpoint, or local snapshot file.
export async function resolveTarget(target) {
  if (/^https?:\/\//i.test(target)) {
    const u = validateUrl(target);
    const isWellKnown = u.pathname.replace(/\/+$/, "") === WELL_KNOWN_PATH;
    const isOrigin = u.pathname === "/" || u.pathname === "";
    return {
      kind: isWellKnown || isOrigin ? "domain" : "endpoint",
      origin: u.origin,
      wellKnownUrl: isWellKnown ? u.toString() : u.origin + WELL_KNOWN_PATH,
      endpointUrl: isWellKnown || isOrigin ? null : u.toString(),
      label: target,
    };
  }
  let st;
  try { st = await stat(target); } catch { throw new UsageError("target is neither an http(s) URL nor an existing file: " + target); }
  if (!st.isFile()) throw new UsageError("target is not a file: " + target);
  let doc;
  try { doc = JSON.parse(await readFile(target, "utf8")); } catch (e) { throw new UsageError("file " + target + " is not valid JSON: " + e.message); }
  if (!isObj(doc)) throw new UsageError("file " + target + " must contain a JSON object");
  return { kind: "file", doc, label: target };
}

// ---------- well-known listing ----------

export function listedEndpoints(doc, origin) {
  const lists = [];
  for (const k of ["endpoints", "resources", "routes", "items"]) if (Array.isArray(doc[k])) lists.push(doc[k]);
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    for (const e of list) {
      let method = "GET";
      let url = null;
      let entry = {};
      if (typeof e === "string") url = e;
      else if (isObj(e)) {
        entry = e;
        if (typeof e.method === "string") method = e.method.toUpperCase();
        url = e.url ?? e.resource ?? (typeof e.path === "string" && origin ? origin + e.path : null);
      }
      if (typeof url !== "string" || !url) continue;
      try { url = new URL(url, origin || undefined).toString(); } catch { continue; }
      const key = method + " " + url;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ method, url, entry });
    }
  }
  return out;
}

function findBuyUrl(...sources) {
  const hits = [];
  const visit = (node, path, depth) => {
    if (depth > 4 || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach((n, i) => visit(n, path + "[" + i + "]", depth + 1)); return; }
    for (const [k, v] of Object.entries(node)) {
      if ((k === "buy_url" || k === "buyUrl") && typeof v === "string" && v) {
        const cur = node.currency ?? node.price_currency ?? null;
        hits.push({ buyUrl: v, currency: typeof cur === "string" ? cur : null, path: path + "." + k });
      } else visit(v, path + "." + k, depth + 1);
    }
  };
  for (const s of sources) visit(s.doc, s.label, 0);
  return hits;
}

function checkBuyUrls(hits, add) {
  if (hits.length === 0) {
    add("stripe-buy-url", 5, "warn", "no Stripe USD buy_url found; card buyers have no checkout link");
    return null;
  }
  const bad = [];
  for (const h of hits) {
    let u = null;
    try { u = new URL(h.buyUrl); } catch { /* reported below */ }
    if (!u || u.protocol !== "https:") bad.push(h.path + " " + h.buyUrl + " is not an https URL");
    if (h.currency && h.currency.toUpperCase() !== "USD") bad.push(h.path + " currency " + h.currency + " is not USD");
  }
  const distinctBuy = [...new Set(hits.map((h) => h.buyUrl))];
  if (bad.length) add("stripe-buy-url", 5, "fail", bad.join("; "));
  else add("stripe-buy-url", 5, "pass", "Stripe USD checkout " + hits[0].buyUrl + (distinctBuy.length > 1 ? " and " + (distinctBuy.length - 1) + " more USD offer(s): " + distinctBuy.slice(1).join(", ") : "") + " listed in " + hits.length + " place(s), kept separate from the USDC quote");
  return { buyUrl: distinctBuy[0], buyUrls: distinctBuy, currency: "USD" };
}

// ---------- minimal JSON Schema (Draft 2020-12 subset) check ----------

function typeOf(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

export function validateAgainstSchema(value, schema, path = "#", errors = [], depth = 0) {
  if (depth > 32 || schema === true) return errors;
  if (schema === false) { errors.push(path + ": false schema rejects every value"); return errors; }
  if (!isObj(schema)) return errors;
  const t = typeOf(value);
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = types.some((x) => x === t || (x === "number" && t === "integer"));
    if (!ok) { errors.push(path + ": expected type " + types.join("|") + ", got " + t); return errors; }
  }
  if (schema.const !== undefined && JSON.stringify(schema.const) !== JSON.stringify(value)) errors.push(path + ": value is not the const " + JSON.stringify(schema.const));
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) errors.push(path + ": value is not in enum");
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) errors.push(path + ": shorter than minLength " + schema.minLength);
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) errors.push(path + ": longer than maxLength " + schema.maxLength);
    if (typeof schema.pattern === "string") { try { if (!new RegExp(schema.pattern, "u").test(value)) errors.push(path + ": does not match pattern"); } catch { /* invalid pattern ignored */ } }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) errors.push(path + ": below minimum " + schema.minimum);
    if (typeof schema.maximum === "number" && value > schema.maximum) errors.push(path + ": above maximum " + schema.maximum);
  }
  if (Array.isArray(value)) {
    if (schema.items !== undefined) value.forEach((v, i) => validateAgainstSchema(v, schema.items, path + "[" + i + "]", errors, depth + 1));
    if (typeof schema.minItems === "number" && value.length < schema.minItems) errors.push(path + ": fewer than minItems " + schema.minItems);
  }
  if (isObj(value)) {
    const props = isObj(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const r of schema.required) if (!(r in value)) errors.push(path + ": missing required property " + JSON.stringify(r));
    }
    for (const [k, v] of Object.entries(value)) {
      if (k in props) validateAgainstSchema(v, props[k], path + "." + k, errors, depth + 1);
      else if (schema.additionalProperties === false) errors.push(path + ": additional property " + JSON.stringify(k) + " is not allowed");
      else if (isObj(schema.additionalProperties)) validateAgainstSchema(v, schema.additionalProperties, path + "." + k, errors, depth + 1);
    }
  }
  if (Array.isArray(schema.allOf)) for (const s of schema.allOf) validateAgainstSchema(value, s, path, errors, depth + 1);
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((s) => validateAgainstSchema(value, s, path, [], depth + 1).length === 0)) errors.push(path + ": matches no anyOf branch");
  if (Array.isArray(schema.oneOf) && schema.oneOf.filter((s) => validateAgainstSchema(value, s, path, [], depth + 1).length === 0).length !== 1) errors.push(path + ": does not match exactly one oneOf branch");
  return errors;
}

export function checkBazaar(bazaar, method) {
  if (!isObj(bazaar)) return { ok: false, problems: ["extensions.bazaar is missing"], warnings: [] };
  const problems = [];
  const warnings = [];
  const info = bazaar.info;
  if (!isObj(info)) problems.push("extensions.bazaar.info is missing");
  else {
    if (!isObj(info.input)) problems.push("extensions.bazaar.info.input is missing");
    if (!isObj(info.output)) problems.push("extensions.bazaar.info.output is missing");
    if (isObj(info.input)) {
      if (info.input.type !== "http") problems.push("extensions.bazaar.info.input.type " + show(info.input.type) + " is not \"http\"");
      if (typeof info.input.method === "string" && method && info.input.method.toUpperCase() !== method) {
        warnings.push("extensions.bazaar.info.input.method " + info.input.method + " differs from the probed method " + method);
      }
    }
  }
  const schema = bazaar.schema;
  if (!isObj(schema)) problems.push("extensions.bazaar.schema is missing");
  else {
    if (schema.$schema !== DRAFT_2020_12) warnings.push("extensions.bazaar.schema.$schema " + show(schema.$schema) + " is not " + DRAFT_2020_12);
    if (schema.type !== "object") warnings.push("extensions.bazaar.schema.type " + show(schema.type) + " is not \"object\"");
    if (isObj(info)) {
      const errs = validateAgainstSchema(info, schema);
      for (const e of errs.slice(0, 5)) problems.push("extensions.bazaar.info does not conform to schema: " + e);
    }
  }
  return { ok: problems.length === 0, problems, warnings };
}

// ---------- challenge extraction ----------

function offerAmount(o) {
  for (const k of ["amount", "maxAmountRequired", "max_amount_required"]) {
    if (o[k] !== undefined && o[k] !== null) return { raw: o[k], atomic: atomicToBigInt(o[k]) };
  }
  return { raw: undefined, atomic: null };
}

function summarizeOffer(o) {
  const amt = offerAmount(o);
  return {
    scheme: typeof o.scheme === "string" ? o.scheme : "exact",
    network: o.network ?? null,
    networkNormalized: normalizeNetwork(o.network),
    amount: amt.atomic === null ? null : amt.atomic.toString(),
    amountRaw: amt.raw ?? null,
    asset: typeof o.asset === "string" ? o.asset : (o.asset ?? null),
    payTo: o.payTo ?? o.pay_to ?? null,
    outputSchema: isObj(o.outputSchema) ? o.outputSchema : null,
  };
}

function offersOf(doc) {
  return Array.isArray(doc?.accepts) ? doc.accepts.filter(isObj) : [];
}

function pickOffer(offers) {
  if (!offers.length) return null;
  const exact = offers.filter((o) => (typeof o.scheme === "string" ? o.scheme.toLowerCase() : "exact") === "exact");
  const pool = exact.length ? exact : offers;
  return pool.find((o) => normalizeNetwork(o.network) === "eip155:8453") || pool[0];
}

export function extractChallenge(capture) {
  const out = { headerName: null, headerDoc: null, headerError: null, v2: null, v1: null, bodyOffers: [], bodyDoc: null };
  const h = capture.headers || {};
  out.headerName = h["payment-required"] !== undefined ? "payment-required" : h["x-payment-required"] !== undefined ? "x-payment-required" : null;
  if (out.headerName) {
    const dec = decodeBase64Json(h[out.headerName]);
    if (!dec.ok) out.headerError = out.headerName.toUpperCase() + " header could not be decoded: " + dec.error;
    else {
      out.headerDoc = dec.json;
      const o = pickOffer(offersOf(dec.json));
      if (o) out.v2 = { source: out.headerName.toUpperCase() + " header", x402Version: dec.json.x402Version ?? null, ...summarizeOffer(o) };
      else out.headerError = out.headerName.toUpperCase() + " header has no accepts[] offer";
    }
  }
  if (isObj(capture.body)) {
    out.bodyDoc = capture.body;
    out.bodyOffers = offersOf(capture.body).map(summarizeOffer);
    const o = pickOffer(offersOf(capture.body));
    if (o) out.v1 = { source: "JSON body", x402Version: capture.body.x402Version ?? null, ...summarizeOffer(o) };
  }
  return out;
}

// ---------- findings and scoring ----------

function makeCollector(scope) {
  const findings = [];
  const add = (id, weight, status, message) => findings.push({ id, scope, status, weight, message });
  return { findings, add };
}

function scoreOf(findings) {
  const total = findings.reduce((s, f) => s + f.weight, 0);
  if (total === 0) return 0;
  const got = findings.reduce((s, f) => s + (f.status === "pass" ? f.weight : f.status === "warn" ? f.weight / 2 : 0), 0);
  return Math.round((got / total) * 100);
}

// Audits one unpaid 402 capture. Returns endpoint result with findings and score.
export function auditChallenge(capture, { method = "GET", url = capture.url } = {}) {
  const { findings, add } = makeCollector(method + " " + url);
  const result = {
    method, url, httpStatus: capture.status, atomicAmount: null, usdcAmount: null,
    payTo: null, asset: null, network: null, bazaar: false, v1Discoverable: null,
    parity: { compared: false, match: null, mismatches: [] }, stripeFallback: null, findings, score: 0,
  };
  if (capture.error) {
    add("http-402", 10, "fail", capture.error);
    return result;
  }
  add("http-402", 10, capture.status === 402 ? "pass" : "fail",
    capture.status === 402 ? "unpaid " + method + " returned HTTP 402" : "unpaid " + method + " returned HTTP " + capture.status + " instead of HTTP 402");
  if (capture.status !== 402) { result.score = scoreOf(findings); return result; }

  const ch = extractChallenge(capture);
  if (!ch.headerName) add("v2-payment-required", 10, "fail", "HTTP 402 response has no PAYMENT-REQUIRED header");
  else if (!ch.v2) add("v2-payment-required", 10, "fail", ch.headerError);
  else if (ch.v2.x402Version !== 2) add("v2-payment-required", 10, "warn", ch.headerName.toUpperCase() + " header decodes but x402Version is " + show(ch.v2.x402Version) + " instead of 2");
  else add("v2-payment-required", 10, "pass", ch.headerName.toUpperCase() + " header decodes to x402 v2 with " + offersOf(ch.headerDoc).length + " accepts[] offer(s)");

  const headerBazaar = ch.headerDoc?.extensions?.bazaar;
  const bodyBazaar = ch.bodyDoc?.extensions?.bazaar;
  const bazaar = headerBazaar ?? bodyBazaar;
  const bz = checkBazaar(bazaar, method);
  if (bz.ok) {
    const where = headerBazaar ? "PAYMENT-REQUIRED header" : "JSON body";
    const extra = bz.warnings.length ? "; " + bz.warnings.join("; ") : "";
    add("bazaar-extension", 15, bz.warnings.length ? "warn" : "pass", "extensions.bazaar { info: { input, output }, schema } present in the " + where + " and info conforms to schema" + extra);
  } else {
    add("bazaar-extension", 15, "fail", bz.problems.concat(bz.warnings).join("; "));
  }
  result.bazaar = bz.ok;

  const v1Offer = ch.bodyOffers.find((o) => isObj(o.outputSchema?.input));
  if (v1Offer) {
    const disc = v1Offer.outputSchema.input.discoverable;
    result.v1Discoverable = disc === true;
    if (disc === true) add("v1-output-schema", 10, "pass", "v1 body accepts[].outputSchema.input present with discoverable: true");
    else add("v1-output-schema", 10, "warn", "v1 body accepts[].outputSchema.input present but discoverable is " + show(disc));
  } else if (ch.bodyOffers.length) add("v1-output-schema", 10, "fail", "v1 body accepts[] carries no outputSchema.input");
  else add("v1-output-schema", 10, "fail", "HTTP 402 JSON body carries no accepts[] offers");

  // Parity compares the v2 header offer with the body offer on the same network, else the picked body offer.
  const bodyMatch = ch.v2 ? (ch.bodyOffers.find((o) => o.networkNormalized === ch.v2.networkNormalized && o.amount === ch.v2.amount) || ch.bodyOffers.find((o) => o.networkNormalized === ch.v2.networkNormalized) || ch.v1) : null;
  if (ch.v2 && bodyMatch) {
    result.parity.compared = true;
    const m = result.parity.mismatches;
    if (ch.v2.amount === null || bodyMatch.amount === null) m.push("amount is missing or not an atomic integer (header " + show(ch.v2.amountRaw) + ", body " + show(bodyMatch.amountRaw) + ")");
    else if (ch.v2.amount !== bodyMatch.amount) m.push("amount differs: header " + ch.v2.amount + " vs body " + bodyMatch.amount);
    if (lc(ch.v2.payTo) !== lc(bodyMatch.payTo)) m.push("payTo differs: header " + ch.v2.payTo + " vs body " + bodyMatch.payTo);
    if (lc(ch.v2.asset) !== lc(bodyMatch.asset)) m.push("asset differs: header " + ch.v2.asset + " vs body " + bodyMatch.asset);
    if (ch.v2.networkNormalized !== bodyMatch.networkNormalized) m.push("network differs: header " + ch.v2.network + " vs body " + bodyMatch.network);
    result.parity.match = m.length === 0;
    add("quote-parity", 10, m.length ? "fail" : "pass", m.length ? "v2 header and v1 body disagree: " + m.join("; ") : "v2 header and v1 body agree on amount, payTo, asset, and network");
  } else {
    add("quote-parity", 10, "warn", ch.v2 ? "no v1 body offer to compare with the v2 header" : "no v2 header offer to compare with the v1 body");
  }

  const sides = [ch.v2 && { side: "v2 header", ...ch.v2 }, ...ch.bodyOffers.map((o, i) => ({ side: "body accepts[" + i + "]", ...o }))].filter(Boolean);
  if (sides.length === 0) {
    add("payto", 8, "fail", "no offer to read payTo from");
    add("asset-network", 8, "fail", "no offer to read asset and network from");
  } else {
    const payBad = sides.map((s) => ({ s, c: checkPayTo(s.payTo) })).filter((x) => !x.c.ok);
    const p0 = sides[0];
    add("payto", 8, payBad.length ? "fail" : "pass", payBad.length ? payBad.map((x) => x.s.side + ": " + x.c.reason).join("; ")
      : "payTo " + p0.payTo + " is valid" + (lc(p0.payTo) === lc(TREASURY) ? " (Base USDC treasury)" : "") + " across " + sides.length + " offer(s)");
    const anBad = [];
    for (const s of sides) {
      if (lc(s.asset) !== lc(BASE_USDC_ASSET)) anBad.push(s.side + ": asset " + show(s.asset) + " is not Base USDC " + BASE_USDC_ASSET);
      if (s.networkNormalized !== "eip155:8453") anBad.push(s.side + ": network " + show(s.network) + " is not Base (base or eip155:8453)");
    }
    add("asset-network", 8, anBad.length ? "fail" : "pass", anBad.length ? anBad.join("; ") : "every offer prices in Base USDC " + BASE_USDC_ASSET + " on Base");
  }

  const primary = ch.v2 ?? ch.v1;
  if (primary) {
    result.payTo = primary.payTo;
    result.asset = primary.asset;
    result.network = primary.network;
    if (primary.amount !== null) { result.atomicAmount = primary.amount; result.usdcAmount = atomicToUsdc(BigInt(primary.amount)); }
  }

  const hits = findBuyUrl({ doc: ch.bodyDoc, label: "body" }, { doc: ch.headerDoc, label: "header" });
  if (hits.length) result.stripeFallback = { buyUrl: hits[0].buyUrl, currency: "USD" };
  result.score = scoreOf(findings);
  return result;
}

// ---------- well-known audit ----------

export function auditWellKnown(capture, origin) {
  const { findings, add } = makeCollector("well-known");
  const res = { url: capture.url, httpStatus: capture.status, present: false, listed: [], service: null, findings, score: 0, stripeFallback: null };
  if (capture.error) { add("well-known-x402", 10, "fail", "GET " + capture.url + ": " + capture.error); return res; }
  if (capture.status !== 200 || !isObj(capture.body)) {
    add("well-known-x402", 10, "fail", "GET " + capture.url + " returned HTTP " + capture.status + (capture.status === 200 ? " with a non-object JSON body" : "") + "; Bazaar crawlers read /.well-known/x402");
    return res;
  }
  res.present = true;
  res.service = typeof capture.body.service === "string" ? capture.body.service : null;
  add("well-known-x402", 10, "pass", "GET " + WELL_KNOWN_PATH + " returned HTTP 200 JSON" + (res.service ? " for service " + res.service : ""));
  const listed = listedEndpoints(capture.body, origin);
  res.listed = listed.map(({ method, url }) => ({ method, url }));
  add("well-known-endpoints", 5, listed.length ? "pass" : "fail", listed.length ? "lists " + listed.length + " paid endpoint(s)" : "lists no paid endpoints");

  if (listed.length) {
    const bad = [];
    for (const e of listed) {
      const label = e.method + " " + e.url;
      const amt = offerAmount({ ...e.entry, amount: e.entry.amount ?? e.entry.maxAmountRequired ?? e.entry.amount_atomic ?? capture.body.price?.amount_atomic ?? capture.body.amount_atomic });
      if (amt.atomic === null || amt.atomic === 0n) bad.push(label + ": amount " + show(amt.raw) + " is not a positive atomic integer");
      const payTo = e.entry.payTo ?? capture.body.price?.payTo ?? capture.body.payTo;
      const c = checkPayTo(payTo);
      if (!c.ok) bad.push(label + ": " + c.reason);
      const asset = e.entry.asset ?? capture.body.price?.asset ?? capture.body.asset;
      if (lc(asset) !== lc(BASE_USDC_ASSET)) bad.push(label + ": asset " + show(asset) + " is not Base USDC " + BASE_USDC_ASSET);
      const net = normalizeNetwork(e.entry.network ?? capture.body.price?.network ?? capture.body.network);
      if (net !== "eip155:8453") bad.push(label + ": network " + show(e.entry.network ?? capture.body.price?.network ?? capture.body.network) + " is not Base");
    }
    add("well-known-pricing", 5, bad.length ? "fail" : "pass", bad.length ? bad.slice(0, 6).join("; ") : "every listed endpoint prices in atomic Base USDC to a valid payTo on Base");
  }
  const hits = findBuyUrl({ doc: capture.body, label: "well-known" });
  res.buyHits = hits;
  res.score = scoreOf(findings);
  return res;
}

// ---------- orchestration ----------

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

function snapshotCaptures(doc) {
  // Snapshot file formats:
  // 1. { wellKnown: <doc>, challenges: [ { url, method, status, headers, body } ] }
  // 2. { url, method, status, headers, body }: one captured 402 response
  // 3. a /.well-known/x402 document
  const norm = (c) => ({
    status: Number(c.status ?? c.httpStatus ?? 0),
    headers: lowerHeaders(c.headers),
    body: parseJsonMaybe(c.body),
    url: typeof c.url === "string" ? c.url : "(snapshot)",
    method: typeof c.method === "string" ? c.method.toUpperCase() : null,
    error: null,
  });
  if (Array.isArray(doc.challenges) || isObj(doc.wellKnown)) {
    const wk = isObj(doc.wellKnown) ? { status: 200, headers: {}, body: doc.wellKnown, url: WELL_KNOWN_PATH, error: null } : null;
    return { wellKnown: wk, challenges: (Array.isArray(doc.challenges) ? doc.challenges : []).filter(isObj).map(norm), origin: typeof doc.origin === "string" ? doc.origin : null };
  }
  if (doc.status !== undefined && (doc.headers !== undefined || doc.body !== undefined)) {
    return { wellKnown: null, challenges: [norm(doc)], origin: null };
  }
  if (isObj(doc.response) && (doc.response.status !== undefined)) {
    return { wellKnown: null, challenges: [norm({ ...doc.response, url: doc.url, method: doc.method })], origin: null };
  }
  return { wellKnown: { status: 200, headers: {}, body: doc, url: WELL_KNOWN_PATH, error: null }, challenges: [], origin: null };
}

export async function audit(target, { method = null, timeoutMs = 15000 } = {}) {
  const t = await resolveTarget(target);
  const report = {
    tool: TOOL, version: VERSION, target: t.label, mode: t.kind, readOnly: true, paymentHeadersSent: false,
    wellKnown: null, endpoints: [], stripeFallback: null, findings: [], score: 0, verdict: "FAIL", exitCode: 1,
  };
  let wkCapture = null;
  let origin = null;
  let endpointJobs = [];
  let fileNote = null;

  if (t.kind === "file") {
    const snap = snapshotCaptures(t.doc);
    wkCapture = snap.wellKnown;
    origin = snap.origin;
    endpointJobs = snap.challenges.map((c) => ({ method: method ?? c.method ?? "GET", url: c.url, capture: c }));
    if (endpointJobs.length === 0 && snap.wellKnown) fileNote = "snapshot holds the /.well-known/x402 document only; live 402 challenges are audited when the target is a URL";
  } else {
    origin = t.origin;
    wkCapture = await fetchCapture(t.wellKnownUrl, { timeoutMs });
    if (t.kind === "endpoint") endpointJobs.push({ method: method ?? "GET", url: t.endpointUrl });
  }

  let listed = [];
  if (wkCapture) {
    report.wellKnown = auditWellKnown(wkCapture, origin);
    listed = report.wellKnown.present ? listedEndpoints(wkCapture.body, origin) : [];
  }

  if (t.kind === "domain") {
    for (const e of listed) endpointJobs.push({ method: method ?? e.method, url: e.url });
  } else if (t.kind === "endpoint" && listed.length) {
    const given = new URL(t.endpointUrl);
    const match = listed.find((e) => { try { return new URL(e.url).pathname === given.pathname; } catch { return false; } });
    if (match && !method) endpointJobs[0].method = match.method === "POST" && endpointJobs[0].method === "GET" ? "GET" : endpointJobs[0].method;
  }
  const truncated = endpointJobs.length > MAX_ENDPOINTS;
  endpointJobs = endpointJobs.slice(0, MAX_ENDPOINTS);

  const live = endpointJobs.filter((j) => !j.capture);
  for (const j of live) {
    try { validateUrl(j.url); } catch (e) { j.capture = { status: 0, headers: {}, body: null, url: j.url, error: e.message }; }
  }
  await mapLimit(live.filter((j) => !j.capture), 4, async (j) => { j.capture = await fetchCapture(j.url, { method: j.method, timeoutMs }); });

  for (const j of endpointJobs) report.endpoints.push(auditChallenge(j.capture, { method: j.method, url: j.url }));

  const top = [];
  const addTop = (id, weight, status, message) => top.push({ id, scope: "discovery", status, weight, message });
  if (report.endpoints.length === 0) {
    addTop("paid-endpoints-probed", 10, t.kind === "file" ? "warn" : "fail", fileNote ?? "no paid endpoint was found to probe; list them in /.well-known/x402 or pass a paid endpoint URL");
  } else {
    addTop("paid-endpoints-probed", 10, "pass", "audited " + report.endpoints.length + " unpaid 402 challenge(s)" + (truncated ? " (first " + MAX_ENDPOINTS + ")" : ""));
  }

  // Stripe fallback across well-known and challenges.
  const hits = [...(report.wellKnown?.buyHits ?? [])];
  for (const j of endpointJobs) {
    const ch = extractChallenge(j.capture);
    hits.push(...findBuyUrl({ doc: ch.bodyDoc, label: j.method + " " + j.url + " body" }, { doc: ch.headerDoc, label: j.method + " " + j.url + " header" }));
  }
  const stripeAdd = (id, weight, status, message) => top.push({ id, scope: "discovery", status, weight, message });
  report.stripeFallback = checkBuyUrls(hits, stripeAdd);

  // Listing versus live quote consistency.
  if (listed.length && report.endpoints.length) {
    const diffs = [];
    for (const ep of report.endpoints) {
      let p = null;
      try { p = new URL(ep.url).pathname; } catch { continue; }
      const e = listed.find((l) => { try { return new URL(l.url).pathname === p && l.method === ep.method; } catch { return false; } })
        || listed.find((l) => { try { return new URL(l.url).pathname === p; } catch { return false; } });
      if (!e || ep.httpStatus !== 402) continue;
      const listedAmt = offerAmount({ amount: e.entry.amount ?? e.entry.maxAmountRequired ?? e.entry.amount_atomic ?? wkCapture.body.price?.amount_atomic ?? wkCapture.body.amount_atomic }).atomic;
      if (listedAmt !== null && ep.atomicAmount !== null && listedAmt.toString() !== ep.atomicAmount) diffs.push(ep.method + " " + p + ": listed " + listedAmt + " vs live " + ep.atomicAmount);
      const listedPay = e.entry.payTo ?? wkCapture.body.price?.payTo ?? wkCapture.body.payTo;
      if (typeof listedPay === "string" && typeof ep.payTo === "string" && lc(listedPay) !== lc(ep.payTo)) diffs.push(ep.method + " " + p + ": listed payTo " + listedPay + " vs live " + ep.payTo);
    }
    addTop("listing-live-consistency", 5, diffs.length ? "fail" : "pass", diffs.length ? diffs.join("; ") : "/.well-known/x402 listing matches the live 402 quotes on amount and payTo");
  }

  const all = [...top, ...(report.wellKnown?.findings ?? []), ...report.endpoints.flatMap((e) => e.findings)];
  report.findings = all;
  const total = all.reduce((s, f) => s + f.weight, 0);
  const got = all.reduce((s, f) => s + (f.status === "pass" ? f.weight : f.status === "warn" ? f.weight / 2 : 0), 0);
  report.score = total ? Math.round((got / total) * 100) : 0;
  report.counts = {
    pass: all.filter((f) => f.status === "pass").length,
    warn: all.filter((f) => f.status === "warn").length,
    fail: all.filter((f) => f.status === "fail").length,
  };
  const failed = report.counts.fail > 0;
  report.verdict = failed ? "FAIL" : "PASS";
  report.exitCode = failed ? 1 : 0;
  if (report.wellKnown) delete report.wellKnown.buyHits;
  return report;
}

// ---------- text output ----------

export function formatText(r) {
  const lines = [];
  lines.push(TOOL + " " + VERSION + ": " + r.verdict + "  score " + r.score + "/100  (" + r.counts.pass + " pass, " + r.counts.warn + " warn, " + r.counts.fail + " fail)");
  lines.push("target: " + r.target + "  mode: " + r.mode);
  const mark = (s) => "[" + s.toUpperCase() + "]";
  for (const f of r.findings.filter((x) => x.scope === "discovery" || x.scope === "well-known")) {
    lines.push("  " + mark(f.status).padEnd(7) + f.id.padEnd(28) + f.message);
  }
  for (const ep of r.endpoints) {
    const price = ep.atomicAmount !== null ? ep.atomicAmount + " atomic USDC (" + ep.usdcAmount + " USDC)" : "no quote";
    lines.push("");
    lines.push(ep.method + " " + ep.url + "  HTTP " + ep.httpStatus + "  " + price + "  score " + ep.score + "/100");
    if (ep.payTo) lines.push("  payTo: " + ep.payTo + (lc(ep.payTo) === lc(TREASURY) ? " (Base USDC treasury)" : "") + "  network: " + ep.network);
    for (const f of ep.findings) lines.push("  " + mark(f.status).padEnd(7) + f.id.padEnd(28) + f.message);
  }
  if (r.stripeFallback) {
    lines.push("");
    lines.push("card checkout (USD): " + r.stripeFallback.buyUrl);
  }
  return lines.join("\n");
}
