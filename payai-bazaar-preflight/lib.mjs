// payai-bazaar-preflight core library. Node 22 built-ins only.
// Read-only: fetches an unpaid HTTP 402 challenge or reads a saved fixture,
// then validates PayAI Bazaar discovery, Base USDC integrity, payTo safety,
// card fallback separation, spend cap, and catalog drift.
// It never signs, never attaches payment headers, and never moves funds.

import { readFile } from "node:fs/promises";

export const VERSION = "1.0.0";
export const TOOL = "payai-bazaar-preflight";

export const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
export const TREASURY = "0x8904df3de6dfee6a7c8cc38619d2f17806213cee";
export const USDC_DECIMALS = 6;

export const RULES = Object.freeze([
  ["BAZAAR-402", "Response is HTTP 402 and carries an x402 v2 PAYMENT-REQUIRED header and/or a JSON accepts[] body."],
  ["BAZAAR-V2-EXT", "x402 v2 extensions.bazaar has info.input, info.output, and a JSON schema object."],
  ["BAZAAR-V1-SCHEMA", "x402 v1 accepts[].outputSchema.input is present with type and method or bodyType, queryParams, or bodyFields."],
  ["BAZAAR-ASSET", "Every offer settles in Base USDC (asset 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913; network eip155:8453 for v2, base for v1)."],
  ["BAZAAR-PAYTO", "payTo is a valid EIP-55 EVM address, is not a placeholder, and matches --allow-payto when given."],
  ["BAZAAR-DRIFT", "Live quote matches the --catalog entry on amount, payTo, network, and asset."],
  ["BAZAAR-CAP", "Normalized 6-decimal USDC amount is at or under --max-usdc."],
  ["BAZAAR-FALLBACK", "Optional card buy_url is https and card pricing stays separate from USDC atomic amounts."],
]);

export class UsageError extends Error {}

// ---------- keccak-256 (for EIP-55 checksum) ----------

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
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl64(s[x + 5 * y], KECCAK_ROT[x][y]);
      }
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        s[x + 5 * y] = b[x + 5 * y] ^ (~b[((x + 1) % 5) + 5 * y] & MASK64 & b[((x + 2) % 5) + 5 * y]);
      }
    }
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
  for (let i = 0; i < lower.length; i++) {
    out += parseInt(hash[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i];
  }
  return out;
}

// ---------- address checks ----------

const EVM_RE = /^0x[0-9a-fA-F]{40}$/;

export function checkPayTo(value, allowList = []) {
  if (typeof value !== "string" || value.trim() === "") return { ok: false, reason: "payTo is missing" };
  const addr = value.trim();
  if (!EVM_RE.test(addr)) return { ok: false, reason: `payTo ${addr} is not a 0x-prefixed 40-hex EVM address` };
  const lower = addr.toLowerCase();
  const hex = lower.slice(2);
  if (/^0+$/.test(hex)) return { ok: false, reason: `payTo ${addr} is the zero address placeholder` };
  if (/^f+$/.test(hex)) return { ok: false, reason: `payTo ${addr} is a burn address placeholder` };
  if (hex.startsWith("0000")) return { ok: false, reason: `payTo ${addr} is a 0x0000 placeholder address` };
  if (hex.startsWith("742d")) return { ok: false, reason: `payTo ${addr} is a 0x742d example placeholder address` };
  const body = addr.slice(2);
  const mixed = /[a-f]/.test(body) && /[A-F]/.test(body);
  if (mixed && toChecksumAddress(addr) !== addr) {
    return { ok: false, reason: `payTo ${addr} fails the EIP-55 checksum (expected ${toChecksumAddress(addr)})` };
  }
  if (allowList.length && !allowList.some((a) => String(a).trim().toLowerCase() === lower)) {
    return { ok: false, reason: `payTo ${addr} is not in the allowed payTo list` };
  }
  return { ok: true, checksummed: mixed, reason: null };
}

// ---------- amount helpers ----------

// Atomic USDC is an integer string with 6 decimals. Returns BigInt or null.
export function atomicToBigInt(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v) || v < 0) return null;
    return BigInt(v);
  }
  const s = String(v).trim();
  if (!/^\d+$/.test(s)) return null;
  return BigInt(s);
}

// Parse a human USDC decimal ("0.05") into atomic BigInt. Returns null if invalid or more than 6 decimals.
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
  return frac ? `${whole}.${frac}` : whole.toString();
}

// ---------- decoding ----------

function parseJsonMaybe(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "object") return v;
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t) return null;
  try { return JSON.parse(t); } catch { return null; }
}

export function decodeBase64Json(value) {
  if (typeof value !== "string" || !value.trim()) return { ok: false, error: "empty header" };
  const t = value.trim().replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(t)) return { ok: false, error: "header is not base64" };
  try {
    const text = Buffer.from(t, "base64").toString("utf8");
    const json = JSON.parse(text);
    if (!json || typeof json !== "object") return { ok: false, error: "header JSON is not an object" };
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

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Normalize a captured response into { status, headers, body, url }.
export function normalizeCapture(raw, fallbackUrl = null) {
  if (!isObj(raw)) throw new UsageError("fixture must be a JSON object");
  const looksCaptured = "status" in raw || "headers" in raw || "body" in raw;
  if (!looksCaptured) {
    return { status: 402, headers: {}, body: raw, url: fallbackUrl || raw.resource?.url || null };
  }
  const status = raw.status === undefined || raw.status === null ? 402 : Number(raw.status);
  return {
    status,
    headers: lowerHeaders(raw.headers),
    body: parseJsonMaybe(raw.body) ?? (typeof raw.body === "object" ? raw.body : null),
    url: raw.url || fallbackUrl || null,
  };
}

// ---------- inputs ----------

export async function loadFixture(path) {
  let text;
  try { text = await readFile(path, "utf8"); } catch (e) { throw new UsageError(`cannot read fixture ${path}: ${e.message}`); }
  try { return JSON.parse(text); } catch { throw new UsageError(`fixture ${path} is not valid JSON`); }
}

export async function loadCatalog(path) {
  let text;
  try { text = await readFile(path, "utf8"); } catch (e) { throw new UsageError(`cannot read catalog ${path}: ${e.message}`); }
  try {
    const json = JSON.parse(text);
    if (!isObj(json) && !Array.isArray(json)) throw new Error("not an object");
    return json;
  } catch { throw new UsageError(`catalog ${path} is not a JSON object`); }
}

export async function fetchChallenge(url, { method = "GET", timeoutMs = 15000 } = {}) {
  let u;
  try { u = new URL(url); } catch { throw new UsageError(`invalid url: ${url}`); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    throw new UsageError("url must use https (http is accepted for localhost only)");
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(u, {
      method,
      redirect: "manual",
      signal: ctrl.signal,
      headers: { accept: "application/json", "user-agent": `${TOOL}/${VERSION}` },
      ...(method === "POST" ? { body: "{}", "headers": { accept: "application/json", "content-type": "application/json", "user-agent": `${TOOL}/${VERSION}` } } : {}),
    });
    const text = await res.text();
    return { status: res.status, headers: lowerHeaders(res.headers), body: parseJsonMaybe(text), url: u.toString() };
  } catch (e) {
    throw new UsageError(`request to ${url} failed: ${e.name === "AbortError" ? "timeout" : e.message}`);
  } finally {
    clearTimeout(timer);
  }
}

// ---------- challenge extraction ----------

function offerVersion(offer, containerVersion) {
  if (containerVersion === 1 || containerVersion === 2) return containerVersion;
  const n = String(offer?.network ?? "");
  if (n.startsWith("eip155:") || n.includes(":")) return 2;
  if ("amount" in (offer || {}) && !("maxAmountRequired" in (offer || {}))) return 2;
  return 1;
}

function offerAmount(offer) {
  if (!isObj(offer)) return null;
  if (offer.amount !== undefined) return offer.amount;
  if (offer.maxAmountRequired !== undefined) return offer.maxAmountRequired;
  return null;
}

export function extractChallenge(capture) {
  const headers = capture.headers || {};
  const headerRaw = headers["payment-required"] ?? null;
  const headerSource = headerRaw !== null ? "PAYMENT-REQUIRED" : (headers["x-payment-required"] !== undefined ? "X-PAYMENT-REQUIRED" : null);
  const headerValue = headerRaw ?? headers["x-payment-required"] ?? null;
  let headerJson = null;
  let headerError = null;
  if (headerValue !== null) {
    const d = decodeBase64Json(headerValue);
    if (d.ok) headerJson = d.json; else headerError = d.error;
  }
  const body = isObj(capture.body) ? capture.body : null;
  const bodyAccepts = body && Array.isArray(body.accepts) ? body.accepts : null;

  const offers = [];
  const seen = new Set();
  const addOffers = (container, source) => {
    if (!isObj(container) || !Array.isArray(container.accepts)) return;
    const v = Number(container.x402Version);
    for (const o of container.accepts) {
      if (!isObj(o)) continue;
      const version = offerVersion(o, v === 1 || v === 2 ? v : null);
      const key = JSON.stringify([version, o.scheme, o.network, offerAmount(o), o.payTo, o.asset]);
      if (seen.has(key)) {
        const prev = offers.find((x) => x.key === key);
        if (prev && !prev.sources.includes(source)) prev.sources.push(source);
        if (prev && !prev.raw.outputSchema && o.outputSchema) prev.raw = o;
        continue;
      }
      seen.add(key);
      offers.push({ key, version, source, sources: [source], raw: o });
    }
  };
  if (headerJson) addOffers(headerJson, headerSource);
  if (body) addOffers(body, "body");

  return { headerSource, headerPresent: headerValue !== null, headerJson, headerError, body, bodyAccepts, offers };
}

// ---------- discovery validation ----------

const HTTP_METHODS = new Set(["GET", "HEAD", "DELETE", "POST", "PUT", "PATCH"]);
const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);
const BODY_TYPES = new Set(["json", "form-data", "text"]);

export function validateDiscoveryInput(input, label) {
  const errors = [];
  if (!isObj(input)) return [`${label} is missing or not an object`];
  const type = input.type;
  if (type === "mcp") {
    if (typeof input.toolName !== "string" || !input.toolName) errors.push(`${label}.toolName is required for MCP discovery`);
    if (!isObj(input.inputSchema)) errors.push(`${label}.inputSchema object is required for MCP discovery`);
    return errors;
  }
  if (type !== "http") errors.push(`${label}.type must be "http" or "mcp"`);
  const method = typeof input.method === "string" ? input.method.toUpperCase() : null;
  if (input.method !== undefined && (!method || !HTTP_METHODS.has(method))) {
    errors.push(`${label}.method ${JSON.stringify(input.method)} is not an HTTP method`);
  }
  if (method && BODY_METHODS.has(method)) {
    if (!BODY_TYPES.has(input.bodyType)) errors.push(`${label}.bodyType must be json, form-data, or text for ${method}`);
    if (input.body === undefined && input.bodyFields === undefined) errors.push(`${label}.body is required for ${method}`);
  }
  if (method === null && type === "http") {
    const hasShape = ["bodyType", "queryParams", "bodyFields", "body", "pathParams"].some((k) => input[k] !== undefined);
    if (!hasShape) errors.push(`${label}.method is required when no bodyType, queryParams, bodyFields, or body is declared`);
  }
  if (input.bodyType !== undefined && !BODY_TYPES.has(input.bodyType)) errors.push(`${label}.bodyType must be json, form-data, or text`);
  for (const k of ["queryParams", "pathParams", "bodyFields"]) {
    if (input[k] !== undefined && !isObj(input[k])) errors.push(`${label}.${k} must be an object`);
  }
  return errors;
}

export function validateV2Extension(ext) {
  const errors = [];
  if (!isObj(ext)) return ["extensions.bazaar is missing"];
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
  if (input.method !== undefined && (!method || !HTTP_METHODS.has(method))) errors.push(`outputSchema.input.method ${JSON.stringify(input.method)} is not an HTTP method`);
  const shapeKeys = ["method", "bodyType", "queryParams", "bodyFields"];
  if (!shapeKeys.some((k) => input[k] !== undefined)) errors.push("outputSchema.input needs method, bodyType, queryParams, or bodyFields");
  if (method && BODY_METHODS.has(method) && input.bodyType === undefined && input.bodyFields === undefined && input.body === undefined) {
    errors.push(`outputSchema.input for ${method} needs bodyType or bodyFields`);
  }
  if (input.bodyType !== undefined && !BODY_TYPES.has(input.bodyType)) errors.push("outputSchema.input.bodyType must be json, form-data, or text");
  return errors;
}

// ---------- catalog ----------

export function normalizeNetwork(n) {
  if (n === null || n === undefined) return null;
  const s = String(n).trim().toLowerCase();
  if (s === "base" || s === "eip155:8453") return "base";
  return s;
}

function catalogQuote(catalog) {
  let c = catalog;
  if (Array.isArray(c)) c = c[0];
  if (!isObj(c)) return null;
  for (const k of ["entry", "catalog", "item", "quote", "data"]) {
    if (isObj(c[k]) && !Array.isArray(c.accepts) && c.payTo === undefined && c.amount === undefined && c.maxAmountRequired === undefined) c = c[k];
  }
  let q = c;
  if (Array.isArray(c.accepts) && c.accepts.length) {
    q = c.accepts.find((a) => isObj(a) && String(a.asset || "").toLowerCase() === BASE_USDC) || c.accepts[0];
  }
  if (!isObj(q)) return null;
  const amountRaw = offerAmount(q) ?? offerAmount(c);
  let atomic = atomicToBigInt(amountRaw);
  // Human decimal catalog prices ("0.05") are normalized to atomic units.
  if (atomic === null && amountRaw !== undefined && /\./.test(String(amountRaw))) atomic = usdcToAtomic(amountRaw);
  return {
    amountAtomic: atomic,
    amountRaw: amountRaw ?? null,
    payTo: q.payTo ?? c.payTo ?? null,
    network: q.network ?? c.network ?? null,
    asset: q.asset ?? c.asset ?? null,
    resource: (isObj(c.resource) ? c.resource.url : c.resource) ?? q.resource ?? null,
  };
}

// ---------- fallback ----------

function findBuyUrls(containers) {
  const found = [];
  const visit = (obj, path, depth) => {
    if (!isObj(obj) || depth > 3) return;
    for (const [k, v] of Object.entries(obj)) {
      if ((k === "buy_url" || k === "buyUrl") && typeof v === "string") found.push({ path: path + k, url: v, parent: obj });
      else if (isObj(v)) visit(v, path + k + ".", depth + 1);
    }
  };
  for (const [name, c] of containers) visit(c, name + ".", 0);
  return found;
}

// ---------- main evaluation ----------

export function evaluate(capture, options = {}) {
  const { catalog = null, allowPayTo = [], maxUsdc = null } = options;
  const results = new Map(RULES.map(([id]) => [id, { id, status: "pass", details: [] }]));
  const fail = (id, msg) => { const r = results.get(id); r.status = "fail"; r.details.push(msg); };
  const skip = (id, msg) => { const r = results.get(id); if (r.status !== "fail") r.status = "skip"; if (msg) r.details.push(msg); };
  const note = (id, msg) => results.get(id).details.push(msg);

  const ch = extractChallenge(capture);

  // BAZAAR-402
  if (capture.status !== 402) fail("BAZAAR-402", `status is ${capture.status}, expected 402`);
  if (ch.headerPresent && ch.headerError) fail("BAZAAR-402", `${ch.headerSource} header could not be decoded: ${ch.headerError}`);
  const headerHasAccepts = ch.headerJson && Array.isArray(ch.headerJson.accepts) && ch.headerJson.accepts.length > 0;
  const bodyHasAccepts = Array.isArray(ch.bodyAccepts) && ch.bodyAccepts.length > 0;
  if (!headerHasAccepts && !bodyHasAccepts) fail("BAZAAR-402", "no x402 accepts[] found in PAYMENT-REQUIRED header or JSON body");
  if (ch.offers.length === 0 && (headerHasAccepts || bodyHasAccepts)) fail("BAZAAR-402", "accepts[] contains no offer objects");
  const versions = [...new Set(ch.offers.map((o) => o.version))].sort();
  if (results.get("BAZAAR-402").status === "pass") {
    note("BAZAAR-402", `402 with ${ch.offers.length} offer(s); sources: ${[headerHasAccepts ? ch.headerSource : null, bodyHasAccepts ? "body" : null].filter(Boolean).join(", ")}; x402 versions: ${versions.join(", ")}`);
  }

  // BAZAAR-V2-EXT
  const v2Containers = [];
  if (ch.headerJson && (Number(ch.headerJson.x402Version) === 2 || isObj(ch.headerJson.extensions))) v2Containers.push([ch.headerSource, ch.headerJson]);
  if (ch.body && (Number(ch.body.x402Version) === 2 || isObj(ch.body.extensions))) v2Containers.push(["body", ch.body]);
  const hasV2 = versions.includes(2) || v2Containers.length > 0;
  let bazaarExt = null;
  if (!hasV2) skip("BAZAAR-V2-EXT", "no x402 v2 challenge present");
  else {
    const withExt = v2Containers.find(([, c]) => isObj(c.extensions) && c.extensions.bazaar !== undefined);
    if (!withExt) fail("BAZAAR-V2-EXT", "x402 v2 challenge has no extensions.bazaar discovery declaration");
    else {
      bazaarExt = withExt[1].extensions.bazaar;
      const errs = validateV2Extension(bazaarExt);
      for (const e of errs) fail("BAZAAR-V2-EXT", `${withExt[0]}: ${e}`);
      if (!errs.length) note("BAZAAR-V2-EXT", `${withExt[0]}: extensions.bazaar info.input, info.output, and schema are present`);
      for (const [name, c] of v2Containers) {
        if (name !== withExt[0] && isObj(c.extensions) && c.extensions.bazaar !== undefined && JSON.stringify(c.extensions.bazaar) !== JSON.stringify(bazaarExt)) {
          note("BAZAAR-V2-EXT", `${name}: extensions.bazaar differs from ${withExt[0]}`);
        }
      }
    }
  }

  // BAZAAR-V1-SCHEMA
  const v1Offers = ch.offers.filter((o) => o.version === 1);
  if (!v1Offers.length) skip("BAZAAR-V1-SCHEMA", "no x402 v1 offer present");
  else {
    let ok = 0;
    v1Offers.forEach((o, i) => {
      const errs = validateV1OutputSchema(o.raw);
      for (const e of errs) fail("BAZAAR-V1-SCHEMA", `v1 offer ${i}: ${e}`);
      if (!errs.length) ok++;
    });
    if (ok === v1Offers.length) note("BAZAAR-V1-SCHEMA", `${ok} v1 offer(s) declare outputSchema.input`);
  }

  // BAZAAR-ASSET and BAZAAR-PAYTO and amounts
  const normalized = [];
  ch.offers.forEach((o, i) => {
    const r = o.raw;
    const label = `offer ${i} (v${o.version})`;
    const asset = typeof r.asset === "string" ? r.asset.toLowerCase() : null;
    if (asset !== BASE_USDC) fail("BAZAAR-ASSET", `${label}: asset ${JSON.stringify(r.asset ?? null)} is not Base USDC 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`);
    const net = typeof r.network === "string" ? r.network.trim() : null;
    const wantNet = o.version === 2 ? "eip155:8453" : "base";
    if (net !== wantNet) fail("BAZAAR-ASSET", `${label}: network ${JSON.stringify(r.network ?? null)} is not ${wantNet} for x402 v${o.version}`);
    const p = checkPayTo(r.payTo, allowPayTo);
    if (!p.ok) fail("BAZAAR-PAYTO", `${label}: ${p.reason}`);
    const atomic = atomicToBigInt(offerAmount(r));
    if (atomic === null) fail("BAZAAR-ASSET", `${label}: amount ${JSON.stringify(offerAmount(r))} is not a non-negative integer atomic USDC value`);
    normalized.push({
      version: o.version,
      sources: o.sources,
      scheme: r.scheme ?? null,
      network: r.network ?? null,
      asset: r.asset ?? null,
      payTo: r.payTo ?? null,
      amountAtomic: atomic === null ? null : atomic.toString(),
      amountUsdc: atomic === null ? null : atomicToUsdc(atomic),
      _atomic: atomic,
    });
  });
  if (ch.offers.length && results.get("BAZAAR-ASSET").status === "pass") note("BAZAAR-ASSET", "every offer settles in Base USDC on the expected network");
  if (ch.offers.length && results.get("BAZAAR-PAYTO").status === "pass") note("BAZAAR-PAYTO", allowPayTo.length ? "every payTo is valid and allowed" : "every payTo is a valid non-placeholder address");
  if (!ch.offers.length) { skip("BAZAAR-ASSET", "no offers to check"); skip("BAZAAR-PAYTO", "no offers to check"); }

  const primary = normalized.find((n) => String(n.asset || "").toLowerCase() === BASE_USDC && n._atomic !== null) || normalized[0] || null;

  // BAZAAR-CAP
  if (maxUsdc === null || maxUsdc === undefined) skip("BAZAAR-CAP", "no --max-usdc cap given");
  else if (!primary || primary._atomic === null) fail("BAZAAR-CAP", "no readable USDC amount to compare with the cap");
  else {
    const over = normalized.filter((n) => n._atomic !== null && n._atomic > maxUsdc);
    if (over.length) for (const n of over) fail("BAZAAR-CAP", `offer (v${n.version}) asks ${n.amountUsdc} USDC, above the cap of ${atomicToUsdc(maxUsdc)} USDC`);
    else note("BAZAAR-CAP", `every offer is at or under the cap of ${atomicToUsdc(maxUsdc)} USDC`);
  }

  // BAZAAR-DRIFT
  let catalogInfo = null;
  if (!catalog) skip("BAZAAR-DRIFT", "no --catalog entry given");
  else {
    const cq = catalogQuote(catalog);
    catalogInfo = cq && { amountAtomic: cq.amountAtomic === null ? null : cq.amountAtomic.toString(), amountUsdc: cq.amountAtomic === null ? null : atomicToUsdc(cq.amountAtomic), payTo: cq.payTo, network: cq.network, asset: cq.asset, resource: cq.resource };
    if (!cq) fail("BAZAAR-DRIFT", "catalog entry has no readable quote");
    else if (!primary) fail("BAZAAR-DRIFT", "no live offer to compare with the catalog");
    else {
      const live = normalized.find((n) => cq.payTo && String(n.payTo || "").toLowerCase() === String(cq.payTo).toLowerCase() && n._atomic === cq.amountAtomic) || primary;
      if (cq.amountAtomic === null) fail("BAZAAR-DRIFT", `catalog amount ${JSON.stringify(cq.amountRaw)} is not readable`);
      else if (live._atomic === null) fail("BAZAAR-DRIFT", "live amount is not readable");
      else if (live._atomic !== cq.amountAtomic) {
        const dir = live._atomic > cq.amountAtomic ? "higher" : "lower";
        fail("BAZAAR-DRIFT", `stale catalog price: catalog ${atomicToUsdc(cq.amountAtomic)} USDC, live ${atomicToUsdc(live._atomic)} USDC (${dir} live quote)`);
      }
      if (cq.payTo && String(live.payTo || "").toLowerCase() !== String(cq.payTo).toLowerCase()) {
        fail("BAZAAR-DRIFT", `payTo changed: catalog ${cq.payTo}, live ${live.payTo}`);
      }
      if (!cq.payTo) note("BAZAAR-DRIFT", "catalog entry has no payTo to compare");
      if (cq.network && normalizeNetwork(live.network) !== normalizeNetwork(cq.network)) {
        fail("BAZAAR-DRIFT", `network mismatch: catalog ${cq.network}, live ${live.network}`);
      }
      if (cq.asset && String(live.asset || "").toLowerCase() !== String(cq.asset).toLowerCase()) {
        fail("BAZAAR-DRIFT", `asset changed: catalog ${cq.asset}, live ${live.asset}`);
      }
      if (results.get("BAZAAR-DRIFT").status === "pass") note("BAZAAR-DRIFT", "live quote matches the catalog entry");
    }
  }

  // BAZAAR-FALLBACK
  const containers = [];
  if (ch.body) containers.push(["body", ch.body]);
  if (ch.headerJson) containers.push([ch.headerSource, ch.headerJson]);
  const buys = findBuyUrls(containers);
  const fallback = buys.length ? { buy_url: buys[0].url, path: buys[0].path } : null;
  if (!buys.length) skip("BAZAAR-FALLBACK", "no card buy_url present");
  else {
    for (const b of buys) {
      let u = null;
      try { u = new URL(b.url); } catch { /* invalid */ }
      if (!u || u.protocol !== "https:") fail("BAZAAR-FALLBACK", `${b.path} ${JSON.stringify(b.url)} is not an https URL`);
      const p = b.parent;
      const cur = p.currency ?? p.price_currency ?? null;
      if (cur !== null && String(cur).toUpperCase() !== "USD") {
        fail("BAZAAR-FALLBACK", `${b.path}: card fallback currency ${JSON.stringify(cur)} is not USD`);
      }
      for (const k of ["maxAmountRequired", "asset", "payTo", "amount_atomic", "amountAtomic", "price_usdc", "amount_usdc"]) {
        if (p[k] !== undefined) fail("BAZAAR-FALLBACK", `${b.path}: card fallback carries USDC settlement field ${k}`);
      }
      const price = p.amount ?? p.price ?? p.price_usd ?? null;
      if (price !== null && primary && primary._atomic !== null && primary._atomic >= 1000n && atomicToBigInt(price) === primary._atomic) {
        fail("BAZAAR-FALLBACK", `${b.path}: card price ${price} equals the USDC atomic amount ${primary._atomic}, so the units are conflated`);
      }
      if (u) {
        for (const [qk, qv] of u.searchParams) {
          if (/usdc/i.test(qk) || /usdc/i.test(qv)) fail("BAZAAR-FALLBACK", `${b.path}: card buy_url carries a USDC parameter ${qk}`);
        }
      }
    }
    if (results.get("BAZAAR-FALLBACK").status === "pass") note("BAZAAR-FALLBACK", `${buys.length} https card buy_url present, priced separately from USDC`);
  }

  const rules = [...results.values()];
  const failed = rules.filter((r) => r.status === "fail").map((r) => r.id);
  const verdict = failed.length ? "FAIL" : "PASS";
  return {
    tool: TOOL,
    version: VERSION,
    verdict,
    exitCode: verdict === "PASS" ? 0 : 1,
    failedRules: failed,
    source: { status: capture.status, url: capture.url ?? null },
    challenge: {
      header: ch.headerSource,
      versions,
      offers: normalized.map(({ _atomic, key, ...rest }) => rest),
      selected: primary ? (({ _atomic, ...rest }) => rest)(primary) : null,
      bazaar: bazaarExt ? { input: bazaarExt.info?.input ?? null, output: bazaarExt.info?.output ?? null, hasSchema: isObj(bazaarExt.schema) } : null,
      fallback,
    },
    catalog: catalogInfo,
    rules,
  };
}

export function formatText(result) {
  const lines = [];
  lines.push(`${TOOL} ${result.version}: ${result.verdict}`);
  if (result.source.url) lines.push(`source: ${result.source.url} (status ${result.source.status})`);
  else lines.push(`source: fixture (status ${result.source.status})`);
  const s = result.challenge.selected;
  if (s) {
    lines.push(`quote: ${s.amountUsdc ?? "?"} USDC (atomic ${s.amountAtomic ?? "?"}), network ${s.network}, payTo ${s.payTo}`);
  }
  if (result.challenge.fallback) lines.push(`card fallback: ${result.challenge.fallback.buy_url}`);
  for (const r of result.rules) {
    lines.push(`[${r.status.toUpperCase()}] ${r.id}${r.details.length ? ": " + r.details.join("; ") : ""}`);
  }
  lines.push(`exit code: ${result.exitCode}`);
  return lines.join("\n");
}
