// x402-bazaar-audit core library. Node 22 built-ins only.
// Read-only: sends one unpaid request per endpoint (or reads a saved fixture),
// decodes the x402 v1/v2 HTTP 402 challenge, validates PayAI Bazaar discovery,
// and compares the live quote with the PayAI Bazaar catalog entry.
// It never signs, never attaches payment headers, and never moves funds.

import { readFile } from "node:fs/promises";

export const VERSION = "1.0.0";
export const TOOL = "x402-bazaar-audit";

export const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
export const BASE_USDC_DISPLAY = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const TREASURY = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";
export const USDC_DECIMALS = 6;

export const RULES = Object.freeze([
  ["BZ-402-STATUS", "The live endpoint returns HTTP 402 with an x402 PAYMENT-REQUIRED header (base64 JSON) and/or a JSON accepts[] body."],
  ["BZ-V2-EXT", "x402 v2 extensions.bazaar carries info.input, info.output, and a JSON schema object."],
  ["BZ-V1-OUT", "x402 v1 accepts[].outputSchema.input carries type and method, bodyType, queryParams, or bodyFields."],
  ["BZ-CAT-PRICE", "The catalog USDC atomic amount matches the live 402 quote; upward drift and stale mismatches are flagged."],
  ["BZ-CAT-PAYTO", "payTo is a valid non-placeholder EVM address, matches --allow-payto when pinned, and the catalog payTo equals the live payTo."],
  ["BZ-CAT-NET", "Every offer settles in Base USDC (asset " + BASE_USDC_DISPLAY + "; network eip155:8453 for v2, base for v1) and the catalog network and asset agree with the live quote."],
  ["BZ-MAX-USDC", "Every live USDC amount is at or under the --max-usdc cap."],
  ["BZ-FALLBACK", "An optional card buy_url uses https and card pricing stays separate from USDC atomic amounts."],
]);

export class UsageError extends Error {}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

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
    const d = [0, 1, 2, 3, 4].map((x) => c[(x + 4) % 5] ^ rotl64(c[(x + 1) % 5], 1));
    for (let i = 0; i < 25; i++) s[i] ^= d[i % 5];
    const b = new Array(25);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl64(s[x + 5 * y], KECCAK_ROT[x][y]);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) s[x + 5 * y] = b[x + 5 * y] ^ (~b[((x + 1) % 5) + 5 * y] & MASK64 & b[((x + 2) % 5) + 5 * y]);
    s[0] ^= KECCAK_RC[round];
  }
}

export function keccak256(bytes) {
  const rate = 136;
  const msg = Uint8Array.from(bytes);
  const padded = new Uint8Array(Math.ceil((msg.length + 1) / rate) * rate);
  padded.set(msg);
  padded[msg.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  const s = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let j = 7; j >= 0; j--) lane = (lane << 8n) | BigInt(padded[off + i * 8 + j]);
      s[i] ^= lane;
    }
    keccakF(s);
  }
  let out = "";
  for (let i = 0; i < 4; i++) {
    let lane = s[i];
    for (let j = 0; j < 8; j++) {
      out += Number(lane & 0xffn).toString(16).padStart(2, "0");
      lane >>= 8n;
    }
  }
  return out;
}

export function toChecksumAddress(addr) {
  const lower = addr.toLowerCase().replace(/^0x/, "");
  const hash = keccak256(new TextEncoder().encode(lower));
  let out = "0x";
  for (let i = 0; i < lower.length; i++) out += parseInt(hash[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i];
  return out;
}

// ---------- addresses ----------

const EVM_RE = /^0x[0-9a-fA-F]{40}$/;

export function checkPayTo(value, allowList = []) {
  if (typeof value !== "string" || value.trim() === "") return { ok: false, reason: "payTo is missing" };
  const addr = value.trim();
  if (!EVM_RE.test(addr)) return { ok: false, reason: "payTo " + addr + " is not a 0x-prefixed 40-hex EVM address" };
  const lower = addr.toLowerCase();
  const hex = lower.slice(2);
  if (/^0+$/.test(hex)) return { ok: false, reason: "payTo " + addr + " is the zero address placeholder" };
  if (/^f+$/.test(hex)) return { ok: false, reason: "payTo " + addr + " is a burn address placeholder" };
  if (hex.startsWith("0000")) return { ok: false, reason: "payTo " + addr + " is a 0x0000 placeholder address" };
  if (hex.startsWith("742d")) return { ok: false, reason: "payTo " + addr + " is a 0x742d example placeholder address" };
  const body = addr.slice(2);
  const mixed = /[a-f]/.test(body) && /[A-F]/.test(body);
  if (mixed && toChecksumAddress(addr) !== addr) {
    return { ok: false, reason: "payTo " + addr + " fails the EIP-55 checksum (expected " + toChecksumAddress(addr) + ")" };
  }
  if (allowList.length && !allowList.some((a) => String(a).trim().toLowerCase() === lower)) {
    return { ok: false, reason: "payTo " + addr + " is not in the --allow-payto list" };
  }
  return { ok: true, reason: null };
}

// ---------- amounts ----------

export function atomicToBigInt(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  const s = String(v).trim();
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

// Catalog prices may be atomic integers ("50000") or human decimals ("0.05").
function catalogAmount(v) {
  const a = atomicToBigInt(v);
  if (a !== null) return a;
  if (v !== undefined && v !== null && /\./.test(String(v))) return usdcToAtomic(v);
  return null;
}

export function atomicToUsdc(a) {
  const base = 10n ** BigInt(USDC_DECIMALS);
  const whole = a / base;
  const frac = (a % base).toString().padStart(USDC_DECIMALS, "0").replace(/0+$/, "");
  return frac ? whole + "." + frac : whole.toString();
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
  if (!looksCaptured) return { status: 402, headers: {}, body: raw, url: fallbackUrl };
  return {
    status: raw.status === undefined || raw.status === null ? 402 : Number(raw.status),
    headers: lowerHeaders(raw.headers),
    body: parseJsonMaybe(raw.body) ?? (isObj(raw.body) ? raw.body : null),
    url: raw.url || fallbackUrl || null,
  };
}

// ---------- network I/O (read-only, unpaid) ----------

export async function readJsonSource(src, label) {
  let text;
  if (/^https?:\/\//i.test(src)) {
    const u = new URL(src);
    assertAllowedUrl(u, label);
    const res = await doFetch(u, { method: "GET", timeoutMs: 15000, headers: { accept: "application/json" } }, label);
    text = res.text;
    if (res.status < 200 || res.status >= 300) throw new UsageError(label + " " + src + " returned HTTP " + res.status);
  } else {
    try { text = await readFile(src, "utf8"); } catch (e) { throw new UsageError("cannot read " + label + " " + src + ": " + e.message); }
  }
  try { return JSON.parse(text); } catch { throw new UsageError(label + " " + src + " is not valid JSON"); }
}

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

// One unpaid request. Only Accept, Content-Type, and User-Agent are sent.
export async function fetchChallenge(url, { method = "GET", timeoutMs = 15000 } = {}) {
  let u;
  try { u = new URL(url); } catch { throw new UsageError("invalid url: " + url); }
  assertAllowedUrl(u, "url");
  const headers = { accept: "application/json", "user-agent": TOOL + "/" + VERSION };
  let body;
  if (method === "POST") { headers["content-type"] = "application/json"; body = "{}"; }
  const res = await doFetch(u, { method, timeoutMs, headers, body }, "endpoint");
  return { status: res.status, headers: lowerHeaders(res.headers), body: parseJsonMaybe(res.text), url: u.toString() };
}

// ---------- challenge extraction ----------

function offerVersion(offer, containerVersion) {
  if (containerVersion === 1 || containerVersion === 2) return containerVersion;
  const n = String(offer?.network ?? "");
  if (n.includes(":")) return 2;
  if (isObj(offer) && "amount" in offer && !("maxAmountRequired" in offer)) return 2;
  return 1;
}

function offerAmount(o) {
  if (!isObj(o)) return undefined;
  if (o.amount !== undefined) return o.amount;
  if (o.maxAmountRequired !== undefined) return o.maxAmountRequired;
  return undefined;
}

export function extractChallenge(capture) {
  const headers = capture.headers || {};
  const headerSource = headers["payment-required"] !== undefined ? "PAYMENT-REQUIRED"
    : headers["x-payment-required"] !== undefined ? "X-PAYMENT-REQUIRED" : null;
  const headerValue = headerSource ? headers[headerSource.toLowerCase()] : null;
  let headerJson = null;
  let headerError = null;
  if (headerValue !== null && headerValue !== undefined) {
    const d = decodeBase64Json(headerValue);
    if (d.ok) headerJson = d.json; else headerError = d.error;
  }
  const body = isObj(capture.body) ? capture.body : null;

  const offers = [];
  const seen = new Map();
  const addOffers = (container, source) => {
    if (!isObj(container) || !Array.isArray(container.accepts)) return;
    const v = Number(container.x402Version);
    for (const o of container.accepts) {
      if (!isObj(o)) continue;
      const version = offerVersion(o, v === 1 || v === 2 ? v : null);
      const key = JSON.stringify([version, o.scheme, o.network, offerAmount(o), o.payTo, o.asset]);
      if (seen.has(key)) {
        const prev = seen.get(key);
        if (!prev.sources.includes(source)) prev.sources.push(source);
        if (!prev.raw.outputSchema && o.outputSchema) prev.raw = o;
        continue;
      }
      const entry = { key, version, sources: [source], raw: o };
      seen.set(key, entry);
      offers.push(entry);
    }
  };
  if (headerJson) addOffers(headerJson, headerSource);
  if (body) addOffers(body, "body");
  return { headerSource, headerPresent: headerSource !== null, headerJson, headerError, body, offers };
}

// ---------- Bazaar discovery validation ----------

const HTTP_METHODS = new Set(["GET", "HEAD", "DELETE", "POST", "PUT", "PATCH"]);
const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);
const BODY_TYPES = new Set(["json", "form-data", "text"]);

export function validateDiscoveryInput(input, label) {
  if (!isObj(input)) return [label + " is missing or not an object"];
  const errors = [];
  if (input.type === "mcp") {
    if (typeof input.toolName !== "string" || !input.toolName) errors.push(label + ".toolName is required for MCP discovery");
    if (!isObj(input.inputSchema)) errors.push(label + ".inputSchema object is required for MCP discovery");
    return errors;
  }
  if (input.type !== "http") errors.push(label + '.type must be "http" or "mcp"');
  const method = typeof input.method === "string" ? input.method.toUpperCase() : null;
  if (input.method !== undefined && (!method || !HTTP_METHODS.has(method))) errors.push(label + ".method " + JSON.stringify(input.method) + " is not an HTTP method");
  if (method && BODY_METHODS.has(method)) {
    if (!BODY_TYPES.has(input.bodyType)) errors.push(label + ".bodyType must be json, form-data, or text for " + method);
    if (input.body === undefined && input.bodyFields === undefined) errors.push(label + ".body or bodyFields is required for " + method);
  }
  if (method === null && input.type === "http" && !["bodyType", "queryParams", "bodyFields", "body", "pathParams"].some((k) => input[k] !== undefined)) {
    errors.push(label + ".method is required when no bodyType, queryParams, bodyFields, or body is declared");
  }
  if (input.bodyType !== undefined && !BODY_TYPES.has(input.bodyType)) errors.push(label + ".bodyType must be json, form-data, or text");
  for (const k of ["queryParams", "pathParams", "bodyFields"]) {
    if (input[k] !== undefined && !isObj(input[k])) errors.push(label + "." + k + " must be an object");
  }
  return errors;
}

export function validateV2Extension(ext) {
  if (!isObj(ext)) return ["extensions.bazaar is missing"];
  const errors = [];
  if (!isObj(ext.info)) errors.push("extensions.bazaar.info is missing or not an object");
  else {
    errors.push(...validateDiscoveryInput(ext.info.input, "extensions.bazaar.info.input"));
    if (!isObj(ext.info.output)) errors.push("extensions.bazaar.info.output is missing or not an object");
  }
  if (!isObj(ext.schema)) errors.push("extensions.bazaar.schema is missing or not a JSON Schema object");
  else {
    if (ext.schema.type !== undefined && ext.schema.type !== "object") errors.push("extensions.bazaar.schema.type must be object");
    if (isObj(ext.schema.properties) && !isObj(ext.schema.properties.input)) errors.push("extensions.bazaar.schema.properties.input is missing");
  }
  return errors;
}

export function validateV1OutputSchema(offer) {
  const os = offer?.outputSchema;
  if (!isObj(os)) return ["outputSchema is missing"];
  if (!isObj(os.input)) return ["outputSchema.input is missing or not an object"];
  const input = os.input;
  const errors = [];
  if (input.type !== "http" && input.type !== "mcp") errors.push('outputSchema.input.type must be "http" or "mcp"');
  if (input.type === "mcp") {
    if (typeof input.toolName !== "string" || !input.toolName) errors.push("outputSchema.input.toolName is required for MCP discovery");
    return errors;
  }
  const method = typeof input.method === "string" ? input.method.toUpperCase() : null;
  if (input.method !== undefined && (!method || !HTTP_METHODS.has(method))) errors.push("outputSchema.input.method " + JSON.stringify(input.method) + " is not an HTTP method");
  if (!["method", "bodyType", "queryParams", "bodyFields"].some((k) => input[k] !== undefined)) errors.push("outputSchema.input needs method, bodyType, queryParams, or bodyFields");
  if (method && BODY_METHODS.has(method) && input.bodyType === undefined && input.bodyFields === undefined && input.body === undefined) {
    errors.push("outputSchema.input for " + method + " needs bodyType or bodyFields");
  }
  if (input.bodyType !== undefined && !BODY_TYPES.has(input.bodyType)) errors.push("outputSchema.input.bodyType must be json, form-data, or text");
  return errors;
}

// ---------- catalog ----------

export function normalizeNetwork(n) {
  if (n === null || n === undefined) return null;
  const s = String(n).trim().toLowerCase();
  return s === "base" || s === "eip155:8453" ? "base" : s;
}

export function entryResource(entry) {
  if (!isObj(entry)) return null;
  const r = entry.resource ?? entry.url ?? entry.endpoint ?? null;
  if (isObj(r)) return typeof r.url === "string" ? r.url : null;
  return typeof r === "string" ? r : null;
}

// Returns { entries, batch } or throws UsageError.
export function catalogEntries(catalog) {
  if (catalog === null || catalog === undefined) return { entries: [], batch: false };
  if (Array.isArray(catalog)) return { entries: catalog, batch: true };
  if (!isObj(catalog)) throw new UsageError("catalog must be a JSON object or array");
  for (const k of ["items", "resources"]) {
    if (Array.isArray(catalog[k])) return { entries: catalog[k], batch: true };
  }
  for (const k of ["entry", "catalog", "item", "data"]) {
    if (isObj(catalog[k]) && catalog.accepts === undefined && catalog.payTo === undefined) return { entries: [catalog[k]], batch: false };
  }
  return { entries: [catalog], batch: false };
}

function catalogQuote(entry) {
  if (!isObj(entry)) return null;
  let q = entry;
  if (Array.isArray(entry.accepts) && entry.accepts.length) {
    q = entry.accepts.find((a) => isObj(a) && String(a.asset || "").toLowerCase() === BASE_USDC) || entry.accepts.find(isObj) || {};
  }
  const amountRaw = offerAmount(q) ?? offerAmount(entry) ?? entry.price ?? entry.priceUsdc;
  return {
    amountAtomic: catalogAmount(amountRaw),
    amountRaw: amountRaw ?? null,
    payTo: q.payTo ?? entry.payTo ?? null,
    network: q.network ?? entry.network ?? null,
    asset: q.asset ?? entry.asset ?? null,
    resource: entryResource(entry),
  };
}

// ---------- fallback ----------

function findBuyUrls(containers) {
  const found = [];
  const visit = (obj, path, depth) => {
    if (!isObj(obj) || depth > 4) return;
    for (const [k, v] of Object.entries(obj)) {
      if ((k === "buy_url" || k === "buyUrl") && typeof v === "string") found.push({ path: path + k, url: v, parent: obj });
      else if (isObj(v)) visit(v, path + k + ".", depth + 1);
    }
  };
  for (const [name, c] of containers) visit(c, name + ".", 0);
  return found;
}

// ---------- evaluation of one endpoint ----------

export function evaluate(capture, options = {}) {
  const { catalog = null, allowPayTo = [], maxUsdc = null } = options;
  const results = new Map(RULES.map(([id, description]) => [id, { id, description, status: "pass", details: [] }]));
  const fail = (id, msg) => { const r = results.get(id); r.status = "fail"; r.details.push(msg); };
  const skip = (id, msg) => { const r = results.get(id); if (r.status !== "fail") r.status = "skip"; if (msg) r.details.push(msg); };
  const note = (id, msg) => results.get(id).details.push(msg);
  const passing = (id) => results.get(id).status === "pass";

  const ch = extractChallenge(capture);

  // BZ-402-STATUS
  if (capture.status !== 402) fail("BZ-402-STATUS", "status is " + capture.status + ", expected 402");
  if (ch.headerPresent && ch.headerError) fail("BZ-402-STATUS", ch.headerSource + " header could not be decoded: " + ch.headerError);
  const headerHasAccepts = Boolean(ch.headerJson && Array.isArray(ch.headerJson.accepts) && ch.headerJson.accepts.length);
  const bodyHasAccepts = Boolean(ch.body && Array.isArray(ch.body.accepts) && ch.body.accepts.length);
  if (!headerHasAccepts && !bodyHasAccepts) fail("BZ-402-STATUS", "no x402 accepts[] found in the PAYMENT-REQUIRED header or JSON body");
  else if (!ch.offers.length) fail("BZ-402-STATUS", "accepts[] contains no offer objects");
  const versions = [...new Set(ch.offers.map((o) => o.version))].sort();
  if (passing("BZ-402-STATUS")) {
    note("BZ-402-STATUS", "402 with " + ch.offers.length + " offer(s) from " + [headerHasAccepts ? ch.headerSource : null, bodyHasAccepts ? "body" : null].filter(Boolean).join(" and ") + "; x402 versions " + versions.join(", "));
  }

  // BZ-V2-EXT
  const v2Containers = [];
  if (ch.headerJson && (Number(ch.headerJson.x402Version) === 2 || isObj(ch.headerJson.extensions))) v2Containers.push([ch.headerSource, ch.headerJson]);
  if (ch.body && (Number(ch.body.x402Version) === 2 || isObj(ch.body.extensions))) v2Containers.push(["body", ch.body]);
  let bazaarExt = null;
  if (!versions.includes(2) && !v2Containers.length) fail("BZ-V2-EXT", "no x402 v2 challenge present, so extensions.bazaar is missing");
  else {
    const withExt = v2Containers.find(([, c]) => isObj(c.extensions) && c.extensions.bazaar !== undefined);
    if (!withExt) fail("BZ-V2-EXT", "x402 v2 challenge has no extensions.bazaar discovery declaration");
    else {
      bazaarExt = withExt[1].extensions.bazaar;
      const errs = validateV2Extension(bazaarExt);
      for (const e of errs) fail("BZ-V2-EXT", withExt[0] + ": " + e);
      if (!errs.length) note("BZ-V2-EXT", withExt[0] + ": extensions.bazaar info.input, info.output, and schema are present");
    }
  }

  // BZ-V1-OUT
  const v1Offers = ch.offers.filter((o) => o.version === 1);
  if (!v1Offers.length) fail("BZ-V1-OUT", "no x402 v1 offer present, so outputSchema.input is missing");
  else {
    let ok = 0;
    v1Offers.forEach((o, i) => {
      const errs = validateV1OutputSchema(o.raw);
      for (const e of errs) fail("BZ-V1-OUT", "v1 offer " + i + ": " + e);
      if (!errs.length) ok++;
    });
    if (ok === v1Offers.length) note("BZ-V1-OUT", ok + " v1 offer(s) declare a valid outputSchema.input");
  }

  // Live offers: payTo, network, asset, amount
  const normalized = [];
  ch.offers.forEach((o, i) => {
    const r = o.raw;
    const label = "offer " + i + " (v" + o.version + ")";
    const p = checkPayTo(r.payTo, allowPayTo);
    if (!p.ok) fail("BZ-CAT-PAYTO", label + ": " + p.reason);
    const asset = typeof r.asset === "string" ? r.asset.toLowerCase() : null;
    if (asset !== BASE_USDC) fail("BZ-CAT-NET", label + ": asset " + JSON.stringify(r.asset ?? null) + " is not Base USDC " + BASE_USDC_DISPLAY);
    const wantNet = o.version === 2 ? "eip155:8453" : "base";
    const net = typeof r.network === "string" ? r.network.trim() : null;
    if (net !== wantNet) fail("BZ-CAT-NET", label + ": network " + JSON.stringify(r.network ?? null) + " is not " + wantNet + " for x402 v" + o.version);
    const atomic = atomicToBigInt(offerAmount(r));
    if (atomic === null) fail("BZ-CAT-PRICE", label + ": amount " + JSON.stringify(offerAmount(r) ?? null) + " is not a non-negative integer atomic USDC value");
    normalized.push({
      version: o.version, sources: o.sources, scheme: r.scheme ?? null, network: r.network ?? null,
      asset: r.asset ?? null, payTo: r.payTo ?? null,
      amountAtomic: atomic === null ? null : atomic.toString(),
      amountUsdc: atomic === null ? null : atomicToUsdc(atomic),
      _atomic: atomic,
    });
  });
  if (!ch.offers.length) {
    skip("BZ-CAT-PAYTO", "no live offers to check");
    skip("BZ-CAT-NET", "no live offers to check");
  }
  const primary = normalized.find((n) => String(n.asset || "").toLowerCase() === BASE_USDC && n._atomic !== null) || normalized[0] || null;

  // Catalog comparison
  let catalogInfo = null;
  const cq = catalog ? catalogQuote(catalog) : null;
  if (!catalog) {
    skip("BZ-CAT-PRICE", "no catalog entry given");
  } else if (!cq) {
    fail("BZ-CAT-PRICE", "catalog entry has no readable quote");
  } else {
    catalogInfo = {
      resource: cq.resource,
      amountAtomic: cq.amountAtomic === null ? null : cq.amountAtomic.toString(),
      amountUsdc: cq.amountAtomic === null ? null : atomicToUsdc(cq.amountAtomic),
      payTo: cq.payTo, network: cq.network, asset: cq.asset,
    };
    // BZ-CAT-PRICE
    if (cq.amountAtomic === null) fail("BZ-CAT-PRICE", "catalog amount " + JSON.stringify(cq.amountRaw) + " is not readable");
    else if (!primary || primary._atomic === null) fail("BZ-CAT-PRICE", "no readable live USDC amount to compare with the catalog");
    else {
      const match = normalized.find((n) => n._atomic === cq.amountAtomic && (!cq.payTo || String(n.payTo || "").toLowerCase() === String(cq.payTo).toLowerCase()))
        || normalized.find((n) => n._atomic === cq.amountAtomic);
      if (!match) {
        const dir = primary._atomic > cq.amountAtomic ? "upward drift: live quote is higher" : "stale mismatch: live quote is lower";
        fail("BZ-CAT-PRICE", "catalog lists " + atomicToUsdc(cq.amountAtomic) + " USDC, live quote is " + atomicToUsdc(primary._atomic) + " USDC (" + dir + ")");
      } else if (passing("BZ-CAT-PRICE")) {
        note("BZ-CAT-PRICE", "catalog and live quote agree at " + atomicToUsdc(cq.amountAtomic) + " USDC");
      }
    }
    // BZ-CAT-PAYTO: catalog address integrity and swap detection
    if (cq.payTo === null) note("BZ-CAT-PAYTO", "catalog entry has no payTo to compare");
    else {
      const cp = checkPayTo(cq.payTo);
      if (!cp.ok) fail("BZ-CAT-PAYTO", "catalog " + cp.reason);
      if (primary && String(primary.payTo || "").toLowerCase() !== String(cq.payTo).trim().toLowerCase()) {
        const same = normalized.some((n) => String(n.payTo || "").toLowerCase() === String(cq.payTo).trim().toLowerCase());
        if (!same) fail("BZ-CAT-PAYTO", "payTo swap: catalog " + cq.payTo + ", live " + primary.payTo);
      }
    }
    // BZ-CAT-NET: catalog network and asset agreement
    if (cq.network !== null && normalizeNetwork(cq.network) !== "base") fail("BZ-CAT-NET", "catalog network " + JSON.stringify(cq.network) + " is not Base (eip155:8453 or base)");
    else if (cq.network !== null && primary && normalizeNetwork(primary.network) !== "base") fail("BZ-CAT-NET", "network mismatch: catalog " + cq.network + ", live " + primary.network);
    if (cq.asset !== null && String(cq.asset).toLowerCase() !== BASE_USDC) fail("BZ-CAT-NET", "catalog asset " + JSON.stringify(cq.asset) + " is not Base USDC " + BASE_USDC_DISPLAY);
  }
  if (ch.offers.length && passing("BZ-CAT-PAYTO")) note("BZ-CAT-PAYTO", allowPayTo.length ? "every payTo is valid, non-placeholder, and allowed" : "every payTo is valid and non-placeholder" + (cq && cq.payTo ? ", and the catalog payTo matches live" : ""));
  if (ch.offers.length && passing("BZ-CAT-NET")) note("BZ-CAT-NET", "every offer settles in Base USDC on Base" + (cq ? ", and the catalog agrees" : ""));

  // BZ-MAX-USDC
  if (maxUsdc === null || maxUsdc === undefined) skip("BZ-MAX-USDC", "no --max-usdc cap given");
  else if (!primary || primary._atomic === null) fail("BZ-MAX-USDC", "no readable USDC amount to compare with the cap");
  else {
    const over = normalized.filter((n) => n._atomic !== null && n._atomic > maxUsdc);
    for (const n of over) fail("BZ-MAX-USDC", "offer (v" + n.version + ") asks " + n.amountUsdc + " USDC, above the cap of " + atomicToUsdc(maxUsdc) + " USDC");
    if (!over.length) note("BZ-MAX-USDC", "every offer is at or under the cap of " + atomicToUsdc(maxUsdc) + " USDC");
  }

  // BZ-FALLBACK
  const containers = [];
  if (ch.body) containers.push(["body", ch.body]);
  if (ch.headerJson) containers.push([ch.headerSource, ch.headerJson]);
  const buys = findBuyUrls(containers);
  const fallback = buys.length ? { buy_url: buys[0].url, path: buys[0].path } : null;
  if (!buys.length) skip("BZ-FALLBACK", "no card buy_url present");
  else {
    for (const b of buys) {
      let u = null;
      try { u = new URL(b.url); } catch { /* invalid */ }
      if (!u || u.protocol !== "https:") fail("BZ-FALLBACK", b.path + " " + JSON.stringify(b.url) + " is not an https URL");
      const p = b.parent;
      const cur = p.currency ?? p.price_currency ?? null;
      if (cur !== null && String(cur).toUpperCase() !== "USD") fail("BZ-FALLBACK", b.path + ": card fallback currency " + JSON.stringify(cur) + " is not a card currency");
      for (const k of ["maxAmountRequired", "asset", "payTo", "amount_atomic", "amountAtomic", "price_usdc", "amount_usdc", "network"]) {
        if (p[k] !== undefined) fail("BZ-FALLBACK", b.path + ": card fallback carries the USDC settlement field " + k);
      }
      const price = p.amount ?? p.price ?? p.price_usd ?? null;
      if (price !== null && primary && primary._atomic !== null && primary._atomic >= 1000n && atomicToBigInt(price) === primary._atomic) {
        fail("BZ-FALLBACK", b.path + ": card price " + price + " equals the USDC atomic amount " + primary._atomic + ", so the units are conflated");
      }
      if (u) for (const [qk, qv] of u.searchParams) if (/usdc/i.test(qk) || /usdc/i.test(qv)) fail("BZ-FALLBACK", b.path + ": card buy_url carries a USDC parameter " + qk);
    }
    if (passing("BZ-FALLBACK")) note("BZ-FALLBACK", buys.length + " https card buy_url present, priced separately from USDC amounts");
  }

  const rules = [...results.values()];
  const failedRules = rules.filter((r) => r.status === "fail").map((r) => r.id);
  const verdict = failedRules.length ? "FAIL" : "PASS";
  return {
    resource: capture.url ?? (cq && cq.resource) ?? null,
    status: capture.status,
    verdict,
    failedRules,
    live: primary ? (({ _atomic, ...rest }) => rest)(primary) : null,
    offers: normalized.map(({ _atomic, ...rest }) => rest),
    versions,
    bazaar: bazaarExt ? { input: bazaarExt.info?.input ?? null, output: bazaarExt.info?.output ?? null, hasSchema: isObj(bazaarExt.schema) } : null,
    fallback,
    catalog: catalogInfo,
    rules,
  };
}

// ---------- output ----------

export function buildReport({ mode, source, results }) {
  const passed = results.filter((r) => r.verdict === "PASS").length;
  const failed = results.filter((r) => r.verdict === "FAIL").length;
  const errors = results.filter((r) => r.verdict === "ERROR").length;
  const verdict = errors ? "ERROR" : failed ? "FAIL" : "PASS";
  return {
    tool: TOOL,
    version: VERSION,
    mode,
    source,
    verdict,
    exitCode: errors ? 2 : failed ? 1 : 0,
    summary: { total: results.length, passed, failed, errors },
    results,
  };
}

function pad(s, n) { s = String(s); return s.length >= n ? s : s + " ".repeat(n - s.length); }

export function formatText(report) {
  const lines = [];
  lines.push(TOOL + " " + report.version + ": " + report.verdict);
  if (report.mode === "single") {
    const r = report.results[0];
    lines.push("source: " + (r.resource ?? report.source) + " (status " + r.status + ")");
    if (r.live) lines.push("live quote: " + (r.live.amountUsdc ?? "?") + " USDC (atomic " + (r.live.amountAtomic ?? "?") + "), network " + r.live.network + ", payTo " + r.live.payTo);
    if (r.catalog) lines.push("catalog: " + (r.catalog.amountUsdc ?? "?") + " USDC (atomic " + (r.catalog.amountAtomic ?? "?") + "), network " + r.catalog.network + ", payTo " + r.catalog.payTo);
    if (r.fallback) lines.push("card fallback: " + r.fallback.buy_url);
    for (const x of r.rules) lines.push("[" + x.status.toUpperCase() + "] " + x.id + (x.details.length ? ": " + x.details.join("; ") : ""));
  } else {
    const rows = report.results.map((r) => [r.verdict, String(r.status ?? "-"), r.resource ?? "-", r.failedRules?.join(",") || (r.error ? r.error : "-")]);
    const head = ["VERDICT", "HTTP", "RESOURCE", "FAILED RULES"];
    const w = head.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
    lines.push(head.map((h, i) => pad(h, w[i])).join("  ").trimEnd());
    for (const row of rows) lines.push(row.map((c, i) => pad(c, w[i])).join("  ").trimEnd());
    for (const r of report.results) {
      const fails = (r.rules || []).filter((x) => x.status === "fail");
      for (const x of fails) lines.push("  " + (r.resource ?? "-") + " [" + x.id + "] " + x.details.join("; "));
    }
    lines.push("total " + report.summary.total + ", passed " + report.summary.passed + ", failed " + report.summary.failed + (report.summary.errors ? ", errors " + report.summary.errors : ""));
  }
  lines.push("exit code: " + report.exitCode);
  return lines.join("\n");
}
