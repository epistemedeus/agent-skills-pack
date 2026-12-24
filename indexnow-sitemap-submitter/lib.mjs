// indexnow-sitemap-submitter: zero-dependency IndexNow key verifier, sitemap extractor, and batch submitter.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

export const VERSION = "0.9.0";
export const TOOL = "indexnow-sitemap-submitter";
export const DEFAULT_ENDPOINT = "https://api.indexnow.org/indexnow";
export const MAX_BATCH = 10000;
export const KEY_RE = /^[a-zA-Z0-9-]{8,128}$/;
const UA = "indexnow-sitemap-submitter/0.9.0 (+node)";
const MAX_SITEMAPS = 500;
const MAX_BYTES = 50 * 1024 * 1024;

export class UsageError extends Error {}

export function isValidKey(key) { return typeof key === "string" && KEY_RE.test(key); }

export function normalizeHost(input) {
  if (typeof input !== "string" || !input.trim()) throw new UsageError("Missing host");
  let s = input.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = "https://" + s;
  let u;
  try { u = new URL(s); } catch { throw new UsageError("Invalid host: " + input); }
  if (!u.hostname) throw new UsageError("Invalid host: " + input);
  return u.host.toLowerCase();
}

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, e) => {
    if (e === "amp") return "&";
    if (e === "lt") return "<";
    if (e === "gt") return ">";
    if (e === "quot") return '"';
    if (e === "apos") return "'";
    const cp = e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    try { return String.fromCodePoint(cp); } catch { return m; }
  });
}

// Returns { kind: "urlset"|"sitemapindex"|"unknown", locs: string[] }
export function parseSitemapXml(xml) {
  const text = xml.replace(/<!--[\s\S]*?-->/g, "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  const isIndex = /<(\w+:)?sitemapindex[\s>]/i.test(text);
  const isSet = /<(\w+:)?urlset[\s>]/i.test(text);
  const locs = [];
  if (isIndex) {
    for (const m of text.matchAll(/<(\w+:)?sitemap\b[^>]*>([\s\S]*?)<\/(\w+:)?sitemap\s*>/gi)) {
      const loc = /<(\w+:)?loc\b[^>]*>([\s\S]*?)<\/(\w+:)?loc\s*>/i.exec(m[2]);
      if (loc) locs.push(decodeEntities(loc[2]).trim());
    }
    return { kind: "sitemapindex", locs };
  }
  if (isSet) {
    for (const m of text.matchAll(/<(\w+:)?url\b[^>]*>([\s\S]*?)<\/(\w+:)?url\s*>/gi)) {
      const loc = /<(\w+:)?loc\b[^>]*>([\s\S]*?)<\/(\w+:)?loc\s*>/i.exec(m[2]);
      if (loc) locs.push(decodeEntities(loc[2]).trim());
    }
    return { kind: "urlset", locs };
  }
  // Plain text sitemap: one URL per line
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^https?:\/\//i.test(l));
  if (lines.length) return { kind: "text", locs: lines };
  return { kind: "unknown", locs: [] };
}

function isRemote(src) { return /^https?:\/\//i.test(src); }

function localPath(src) {
  if (src.startsWith("file://")) return fileURLToPath(src);
  return path.resolve(src);
}

async function fetchWithTimeout(url, { timeout = 15000, method = "GET", headers = {}, body } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(url, { method, headers: { "user-agent": UA, ...headers }, body, signal: ctl.signal, redirect: "follow" });
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, buf, url: res.url };
  } finally { clearTimeout(timer); }
}

async function loadSitemap(src, timeout) {
  if (isRemote(src)) {
    const r = await fetchWithTimeout(src, { timeout, headers: { "X-Pilot-QA": "1", accept: "application/xml,text/xml,text/plain,*/*" } });
    if (r.status !== 200) throw new Error("HTTP " + r.status + " fetching " + src);
    let buf = r.buf;
    if (buf.length > MAX_BYTES) throw new Error("Sitemap too large: " + src);
    if ((buf[0] === 0x1f && buf[1] === 0x8b) || /\.gz(\?|$)/i.test(src)) { try { buf = gunzipSync(buf); } catch { /* plain */ } }
    return buf.toString("utf8");
  }
  let buf = await readFile(localPath(src));
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf);
  return buf.toString("utf8");
}

function resolveLoc(loc, parent) {
  if (/^https?:\/\//i.test(loc)) return loc;
  try {
    if (isRemote(parent)) return new URL(loc, parent).href;
    return path.resolve(path.dirname(localPath(parent)), loc);
  } catch { return loc; }
}

export function checkPageUrl(u) {
  let parsed;
  try { parsed = new URL(u); } catch { return "not a valid URL"; }
  if (parsed.protocol !== "https:") return "not https";
  if (!parsed.hostname) return "missing host";
  return null;
}

export async function extractSitemap(source, { limit = Infinity, filter = null, timeout = 15000 } = {}) {
  const sitemaps = [];
  const urls = [];
  const rejected = [];
  const seenSitemaps = new Set();
  const seenUrls = new Set();
  const queue = [isRemote(source) ? source : path.resolve(source)];
  let duplicates = 0;
  let filtered = 0;
  while (queue.length) {
    const src = queue.shift();
    const key = isRemote(src) ? src : path.resolve(src);
    if (seenSitemaps.has(key)) continue;
    if (seenSitemaps.size >= MAX_SITEMAPS) { sitemaps.push({ source: src, kind: "skipped", error: "sitemap count cap reached" }); continue; }
    seenSitemaps.add(key);
    let xml;
    try { xml = await loadSitemap(src, timeout); }
    catch (e) { sitemaps.push({ source: src, kind: "error", error: e.message }); continue; }
    const parsed = parseSitemapXml(xml);
    sitemaps.push({ source: src, kind: parsed.kind, entries: parsed.locs.length });
    if (parsed.kind === "sitemapindex") {
      for (const loc of parsed.locs) queue.push(resolveLoc(loc, src));
      continue;
    }
    for (const loc of parsed.locs) {
      const abs = /^https?:\/\//i.test(loc) ? loc : (isRemote(src) ? resolveLoc(loc, src) : loc);
      if (seenUrls.has(abs)) { duplicates++; continue; }
      seenUrls.add(abs);
      const bad = checkPageUrl(abs);
      if (bad) { rejected.push({ url: abs, reason: bad }); continue; }
      if (filter && !abs.includes(filter)) { filtered++; continue; }
      urls.push(abs);
    }
  }
  const limited = Number.isFinite(limit) ? urls.slice(0, limit) : urls;
  const errors = sitemaps.filter((s) => s.kind === "error");
  return {
    source,
    sitemaps,
    count: limited.length,
    totalValid: urls.length,
    duplicates,
    filtered,
    rejected,
    urls: limited,
    ok: errors.length === 0 && limited.length > 0,
  };
}

export async function verifyKey(hostOrUrl, key, { keyLocation = null, timeout = 15000 } = {}) {
  const host = normalizeHost(hostOrUrl);
  const localHttp = /^http:\/\//i.test(String(hostOrUrl).trim()) && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  const result = { host, key, keyValid: isValidKey(key), keyLocation: keyLocation || (localHttp ? "http://" : "https://") + host + "/" + key + ".txt" };
  if (!result.keyValid) return { ...result, ok: false, status: "INVALID_KEY_FORMAT", message: "Key must be 8 to 128 characters from a-z, A-Z, 0-9, and dash" };
  let loc;
  try { loc = new URL(result.keyLocation); } catch { throw new UsageError("Invalid --key-location: " + result.keyLocation); }
  if (loc.protocol !== "https:" && !(loc.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(loc.hostname))) {
    throw new UsageError("--key-location must be an https URL");
  }
  let r;
  try { r = await fetchWithTimeout(loc.href, { timeout, headers: { "X-Pilot-QA": "1" } }); }
  catch (e) { return { ...result, ok: false, status: "FETCH_ERROR", message: e.name === "AbortError" ? "Timed out" : e.message }; }
  const body = r.buf.toString("utf8");
  const content = body.replace(/^\uFEFF/, "").trim();
  if (r.status !== 200) return { ...result, ok: false, httpStatus: r.status, status: "KEY_FILE_MISSING", message: "Key file returned HTTP " + r.status };
  if (content === key) return { ...result, ok: true, httpStatus: 200, status: "VERIFIED", message: "Key file content matches the key exactly" };
  return { ...result, ok: false, httpStatus: 200, status: "KEY_MISMATCH", found: content.slice(0, 140), message: "Key file content does not match the key" };
}

export function buildPayload(host, key, urls, keyLocation = null) {
  const p = { host, key, urlList: urls };
  if (keyLocation) p.keyLocation = keyLocation;
  else p.keyLocation = "https://" + host + "/" + key + ".txt";
  return p;
}

export function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export function describeStatus(code) {
  return ({ 200: "OK, URLs submitted", 202: "Accepted, key validation pending", 400: "Bad request, invalid format", 403: "Forbidden, key not valid", 422: "Unprocessable, URLs do not belong to host or key mismatch", 429: "Too many requests" })[code] || "Unexpected status";
}

export async function submit({ host, key, urls = [], sitemap = null, endpoint = DEFAULT_ENDPOINT, dryRun = true, batchSize = MAX_BATCH, keyLocation = null, filter = null, limit = Infinity, timeout = 15000 }) {
  const h = normalizeHost(host);
  if (!isValidKey(key)) throw new UsageError("Key must be 8 to 128 characters from a-z, A-Z, 0-9, and dash");
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH) throw new UsageError("--batch-size must be an integer from 1 to " + MAX_BATCH);
  let ep;
  try { ep = new URL(endpoint); } catch { throw new UsageError("Invalid --endpoint: " + endpoint); }
  if (!["https:", "http:"].includes(ep.protocol)) throw new UsageError("--endpoint must be http or https");
  const all = [...urls];
  let extraction = null;
  if (sitemap) {
    extraction = await extractSitemap(sitemap, { filter, limit, timeout });
    if (extraction.sitemaps.some((s) => s.kind === "error") && extraction.urls.length === 0) {
      return { host: h, ok: false, error: "Could not read sitemap " + sitemap, extraction };
    }
    all.push(...extraction.urls);
  }
  const rejected = [];
  const seen = new Set();
  const accepted = [];
  let duplicates = 0;
  for (const raw of all) {
    const u = String(raw).trim();
    if (!u) continue;
    const bad = checkPageUrl(u);
    if (bad) { rejected.push({ url: u, reason: bad }); continue; }
    const uh = new URL(u).host.toLowerCase();
    if (uh !== h) { rejected.push({ url: u, reason: "host " + uh + " differs from " + h }); continue; }
    if (seen.has(u)) { duplicates++; continue; }
    seen.add(u);
    accepted.push(u);
  }
  const batches = chunk(accepted, batchSize).map((list, i) => ({ index: i + 1, payload: buildPayload(h, key, list, keyLocation) }));
  const report = {
    host: h, key, endpoint: ep.href, dryRun, batchSize, keyLocation: keyLocation || "https://" + h + "/" + key + ".txt",
    urlCount: accepted.length, duplicates, rejected, batchCount: batches.length,
    extraction: extraction ? { source: extraction.source, sitemaps: extraction.sitemaps, count: extraction.count } : null,
  };
  if (accepted.length === 0) return { ...report, ok: false, batches: [], error: "No valid https URLs for host " + h };
  if (dryRun) return { ...report, ok: rejected.length === 0, batches: batches.map((b) => ({ index: b.index, urlCount: b.payload.urlList.length, payload: b.payload })) };
  const results = [];
  for (const b of batches) {
    try {
      const r = await fetchWithTimeout(ep.href, { timeout, method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(b.payload) });
      results.push({ index: b.index, urlCount: b.payload.urlList.length, httpStatus: r.status, ok: r.status === 200 || r.status === 202, message: describeStatus(r.status), response: r.buf.toString("utf8").slice(0, 300) });
    } catch (e) {
      results.push({ index: b.index, urlCount: b.payload.urlList.length, httpStatus: null, ok: false, message: e.name === "AbortError" ? "Timed out" : e.message });
    }
  }
  return { ...report, ok: rejected.length === 0 && results.every((r) => r.ok), batches: results };
}
