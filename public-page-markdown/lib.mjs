// public-page-markdown: SSRF-safe URL fetch, clean HTML to Markdown, x402 402 pointer extraction.
// Node 22 built-ins only.
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import http from "node:http";
import https from "node:https";

export const VERSION = "1.0.0";
export const USER_AGENT = "public-page-markdown/1.0.0 (+agent-skills-pack)";
export const ACCEPT = "text/markdown, text/html;q=0.9, */*;q=0.1";
export const BASE_USDC_TREASURY = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";
export const BASE_USDC_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

export class FetchError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

// ---------------------------------------------------------------------------
// SSRF address policy
// ---------------------------------------------------------------------------

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["224.0.0.0", 4],
  ["240.0.0.0", 4],
]) blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["100::", 64], ["2001:db8::", 32],
  ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
]) blocked.addSubnet(net, bits, "ipv6");

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

function mappedV4(address) {
  const a = address.toLowerCase();
  let m = a.match(/^(?:::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/);
  if (m) return m[1];
  m = a.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (m) {
    const hi = parseInt(m[1], 16), lo = parseInt(m[2], 16);
    return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
  }
  return null;
}

// Returns null when the address is public, otherwise a short reason.
export function blockedReason(address, { allowLocal = false } = {}) {
  let addr = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  let family = isIP(addr);
  if (family === 6) {
    const v4 = mappedV4(addr);
    if (v4) { addr = v4; family = 4; }
  }
  if (!family) return "unparseable address";
  const type = family === 4 ? "ipv4" : "ipv6";
  if (allowLocal && loopback.check(addr, type)) return null;
  return blocked.check(addr, type) ? "non-public address " + address : null;
}

function stripBrackets(host) {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

// Parses and validates one URL hop: scheme, hostname literal, then every DNS answer.
export async function checkUrl(raw, base, { allowLocal = false, resolver = lookup } = {}) {
  let url;
  try { url = base ? new URL(raw, base) : new URL(raw); }
  catch { throw new FetchError("INVALID_URL", "Invalid URL: " + raw); }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new FetchError("SSRF_BLOCKED", "Blocked non-HTTP(S) scheme: " + url.protocol);
  }
  const host = stripBrackets(url.hostname).toLowerCase();
  if (!host) throw new FetchError("INVALID_URL", "URL has no host: " + url.href);
  if (!allowLocal && (host === "localhost" || host.endsWith(".localhost"))) {
    throw new FetchError("SSRF_BLOCKED", "Blocked loopback host: " + host);
  }
  let addresses;
  if (isIP(host)) {
    addresses = [{ address: host, family: isIP(host) }];
  } else {
    try { addresses = await resolver(host, { all: true, verbatim: true }); }
    catch (e) { throw new FetchError("DNS_ERROR", "DNS lookup failed for " + host + ": " + (e.code || e.message)); }
  }
  if (!addresses.length) throw new FetchError("DNS_ERROR", "DNS lookup returned no addresses for " + host);
  for (const a of addresses) {
    const reason = blockedReason(a.address, { allowLocal });
    if (reason) throw new FetchError("SSRF_BLOCKED", "Blocked " + host + " (" + a.address + "): " + reason);
  }
  return { url, host, addresses };
}

// ---------------------------------------------------------------------------
// HTTP with pinned DNS and per-hop validation
// ---------------------------------------------------------------------------

function requestOnce(url, addresses, { timeout, maxBytes }) {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === "https:" ? https : http;
    const pick = addresses[0];
    const req = mod.request(url, {
      method: "GET",
      headers: {
        "User-Agent": USER_AGENT,
        Accept: ACCEPT,
        "X-Pilot-QA": "1",
        "Accept-Encoding": "identity",
      },
      lookup: (_host, opts, cb) => {
        if (opts && opts.all) cb(null, [{ address: pick.address, family: pick.family }]);
        else cb(null, pick.address, pick.family);
      },
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > maxBytes) { req.destroy(new FetchError("TOO_LARGE", "Response exceeds " + maxBytes + " bytes")); return; }
        chunks.push(c);
      });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.setTimeout(timeout, () => req.destroy(new FetchError("TIMEOUT", "Request timed out after " + timeout + " ms")));
    req.on("error", (e) => reject(e instanceof FetchError ? e : new FetchError("FETCH_ERROR", e.message)));
    req.end();
  });
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export async function safeFetch(rawUrl, opts = {}) {
  const { timeout = 15000, maxRedirects = 5, allowLocal = false, maxBytes = 5 * 1024 * 1024, resolver = lookup } = opts;
  let current = rawUrl;
  const hops = [];
  for (let i = 0; ; i++) {
    const checked = await checkUrl(current, undefined, { allowLocal, resolver });
    hops.push(checked.url.href);
    const res = await requestOnce(checked.url, checked.addresses, { timeout, maxBytes });
    if (REDIRECTS.has(res.status) && res.headers.location) {
      if (i >= maxRedirects) throw new FetchError("TOO_MANY_REDIRECTS", "More than " + maxRedirects + " redirects");
      let next;
      try { next = new URL(res.headers.location, checked.url); }
      catch { throw new FetchError("FETCH_ERROR", "Invalid redirect Location: " + res.headers.location); }
      current = next.href;
      continue;
    }
    return { ...res, finalUrl: checked.url.href, hops };
  }
}

// ---------------------------------------------------------------------------
// HTML to Markdown
// ---------------------------------------------------------------------------

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW = new Set(["script", "style", "noscript", "textarea", "title"]);
const DROP = new Set(["script", "style", "nav", "footer", "noscript", "template", "svg", "iframe", "object", "head", "form", "button", "select", "dialog"]);
const BLOCK = new Set(["address", "article", "aside", "blockquote", "dd", "details", "div", "dl", "dt", "fieldset", "figcaption", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup", "li", "main", "ol", "p", "pre", "section", "summary", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul"]);

const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "\u00a9", reg: "\u00ae", trade: "\u2122", hellip: "...", mdash: " - ", ndash: "-", lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', bull: "*", middot: "*", laquo: "<<", raquo: ">>", deg: "\u00b0", times: "x", euro: "\u20ac", pound: "\u00a3", yen: "\u00a5", cent: "\u00a2" };

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, e) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return m;
      if (cp === 0x2014) return " - ";
      if (cp === 0x2013) return "-";
      try { return String.fromCodePoint(cp); } catch { return m; }
    }
    const v = NAMED[e.toLowerCase()];
    return v === undefined ? m : v;
  }).replace(/\s*\u2014\s*/g, ", ").replace(/\s*\u2013\s*/g, "-");
}

function parseAttrs(s) {
  const attrs = {};
  const re = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>\`]+)))?/g;
  let m;
  while ((m = re.exec(s))) attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  return attrs;
}

// Tokenizes HTML into a tree: { tag, attrs, children } and text strings.
export function parseHtml(html) {
  const root = { tag: "#root", attrs: {}, children: [] };
  const stack = [root];
  const top = () => stack[stack.length - 1];
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) { top().children.push(html.slice(i)); break; }
    if (lt > i) top().children.push(html.slice(i, lt));
    if (html.startsWith("<!--", lt)) { const end = html.indexOf("-->", lt + 4); i = end === -1 ? n : end + 3; continue; }
    if (html[lt + 1] === "!" || html[lt + 1] === "?") { const end = html.indexOf(">", lt); i = end === -1 ? n : end + 1; continue; }
    const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/.exec(html.slice(lt, lt + 8192));
    if (!m) { top().children.push("<"); i = lt + 1; continue; }
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase();
    i = lt + m[0].length;
    if (closing) {
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].tag === tag) { stack.length = k; break; }
      }
      continue;
    }
    const node = { tag, attrs: parseAttrs(m[3]), children: [] };
    top().children.push(node);
    if (RAW.has(tag)) {
      const close = new RegExp("</" + tag + "\\s*>", "i");
      const rest = html.slice(i);
      const cm = close.exec(rest);
      const raw = cm ? rest.slice(0, cm.index) : rest;
      node.children.push(tag === "title" ? raw : decodeRaw(raw));
      i += cm ? cm.index + cm[0].length : rest.length;
      continue;
    }
    if (!VOID.has(tag) && !/\/\s*$/.test(m[3])) stack.push(node);
  }
  return root;
}

function decodeRaw(s) { return s; }

function findAll(node, pred, out = []) {
  for (const c of node.children || []) {
    if (typeof c === "string") continue;
    if (pred(c)) out.push(c);
    findAll(c, pred, out);
  }
  return out;
}

function textOf(node) {
  if (typeof node === "string") return decodeEntities(node);
  if (DROP.has(node.tag) && node.tag !== "head") return "";
  return (node.children || []).map(textOf).join("");
}

function resolveUrl(href, base) {
  const h = (href || "").trim();
  if (!h) return "";
  if (/^(javascript|data|vbscript):/i.test(h)) return "";
  if (!base) return h;
  try { return new URL(h, base).href; } catch { return h; }
}

function collapse(s) { return s.replace(/\s+/g, " "); }

function escapeInline(s) { return s.replace(/([\\*_\[\]\`])/g, "\\$1"); }

function renderChildren(node, ctx) {
  return (node.children || []).map((c) => render(c, ctx)).join("");
}

function listItems(node, ctx, ordered) {
  const items = (node.children || []).filter((c) => typeof c !== "string" && c.tag === "li");
  let start = parseInt(node.attrs.start || "1", 10);
  if (!Number.isFinite(start)) start = 1;
  const lines = items.map((li, idx) => {
    const marker = ordered ? (start + idx) + ". " : "- ";
    const body = (tidyMarkdown(renderChildren(li, ctx)).trim() || collapse(renderChildren(li, ctx)).trim()).replace(/\n{2,}(?=\s*(?:[-*]|\d+\.) )/g, "\n");
    const pad = " ".repeat(marker.length);
    const parts = body.split("\n");
    return marker + parts.map((p, j) => (j === 0 ? p : pad + p)).join("\n");
  });
  return "\n\n" + lines.join("\n") + "\n\n";
}

function renderTable(node, ctx) {
  const rows = findAll(node, (c) => c.tag === "tr").map((tr) =>
    (tr.children || []).filter((c) => typeof c !== "string" && (c.tag === "td" || c.tag === "th"))
      .map((cell) => collapse(renderInlineOnly(cell, ctx)).trim().replace(/\|/g, "\\|")));
  const filtered = rows.filter((r) => r.length);
  if (!filtered.length) return "";
  const width = Math.max(...filtered.map((r) => r.length));
  const pad = (r) => { const x = r.slice(); while (x.length < width) x.push(""); return "| " + x.join(" | ") + " |"; };
  const out = [pad(filtered[0]), "| " + Array(width).fill("---").join(" | ") + " |", ...filtered.slice(1).map(pad)];
  return "\n\n" + out.join("\n") + "\n\n";
}

function renderInlineOnly(node, ctx) {
  return (node.children || []).map((c) => {
    if (typeof c === "string") return render(c, ctx);
    if (BLOCK.has(c.tag)) return " " + renderInlineOnly(c, ctx) + " ";
    return render(c, ctx);
  }).join("");
}

function codeLang(pre) {
  const code = (pre.children || []).find((c) => typeof c !== "string" && c.tag === "code");
  const cls = (code && code.attrs.class) || pre.attrs.class || "";
  const m = cls.match(/(?:language|lang)-([\w+#-]+)/);
  return m ? m[1] : "";
}

function rawText(node) {
  if (typeof node === "string") return decodeEntities(node);
  if (node.tag === "br") return "\n";
  return (node.children || []).map(rawText).join("");
}

function render(node, ctx) {
  if (typeof node === "string") return escapeInline(collapse(decodeEntities(node)));
  const t = node.tag;
  if (DROP.has(t) || node.attrs.hidden !== undefined || node.attrs["aria-hidden"] === "true") return "";
  switch (t) {
    case "br": return "  \n";
    case "hr": return "\n\n---\n\n";
    case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": {
      const txt = collapse(renderInlineOnly(node, ctx)).trim();
      return txt ? "\n\n" + "#".repeat(Number(t[1])) + " " + txt + "\n\n" : "";
    }
    case "p": return "\n\n" + renderChildren(node, ctx).trim() + "\n\n";
    case "a": {
      const label = collapse(renderChildren(node, ctx)).trim();
      const href = resolveUrl(node.attrs.href, ctx.base);
      if (!href) return label;
      return "[" + (label || href) + "](" + href.replace(/\)/g, "%29").replace(/ /g, "%20") + ")";
    }
    case "img": {
      const src = resolveUrl(node.attrs.src, ctx.base);
      if (!src) return "";
      return "![" + collapse(node.attrs.alt || "").trim() + "](" + src.replace(/\)/g, "%29") + ")";
    }
    case "strong": case "b": {
      const s = renderChildren(node, ctx); const core = s.trim();
      return core ? s.slice(0, s.indexOf(core)) + "**" + core + "**" + s.slice(s.indexOf(core) + core.length) : s;
    }
    case "em": case "i": {
      const s = renderChildren(node, ctx); const core = s.trim();
      return core ? s.slice(0, s.indexOf(core)) + "*" + core + "*" + s.slice(s.indexOf(core) + core.length) : s;
    }
    case "del": case "s": case "strike": {
      const s = renderChildren(node, ctx); const core = s.trim();
      return core ? "~~" + core + "~~" : s;
    }
    case "code": {
      if (ctx.inPre) return rawText(node);
      const s = collapse(rawText(node)).trim();
      if (!s) return "";
      const fence = s.includes("\`") ? "\`\`" : "\`";
      const pad = s.startsWith("\`") || s.endsWith("\`") ? " " : "";
      return fence + pad + s + pad + fence;
    }
    case "pre": {
      const code = rawText(node).replace(/^\n/, "").replace(/\s+$/, "");
      const fence = code.includes("\`\`\`") ? "~~~" : "\`\`\`";
      return "\n\n" + fence + codeLang(node) + "\n" + code + "\n" + fence + "\n\n";
    }
    case "ul": case "ol": return listItems(node, ctx, t === "ol");
    case "blockquote": {
      const inner = renderBlocks(node, ctx).trim();
      if (!inner) return "";
      return "\n\n" + inner.split("\n").map((l) => (l ? "> " + l : ">")).join("\n") + "\n\n";
    }
    case "table": return renderTable(node, ctx);
    case "title": return "";
    default:
      if (BLOCK.has(t)) return "\n\n" + renderChildren(node, ctx) + "\n\n";
      return renderChildren(node, ctx);
  }
}

function renderBlocks(node, ctx) { return renderChildren(node, ctx); }

export function tidyMarkdown(md) {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let inFence = false, fenceMark = "";
  for (let line of lines) {
    const fm = line.match(/^\s*(\`\`\`|~~~)/);
    if (fm) {
      if (!inFence) { inFence = true; fenceMark = fm[1]; }
      else if (fm[1] === fenceMark) inFence = false;
      out.push(line.replace(/\s+$/, ""));
      continue;
    }
    if (!inFence) line = line.replace(/[ \t]+$/g, (m) => (m.length >= 2 ? "  " : ""));
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

export function truncateMarkdown(md, maxChars) {
  if (!maxChars || md.length <= maxChars) return { markdown: md, truncated: false };
  let cut = md.slice(0, maxChars);
  const sp = cut.search(/\s\S*$/);
  if (sp > maxChars * 0.5) cut = cut.slice(0, sp);
  return { markdown: cut.replace(/\s+$/, "") + "\n", truncated: true };
}

export function wordCount(md) {
  const words = md.replace(/[#>*_~\`\[\]()!|-]/g, " ").split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  return words.length;
}

export function htmlToMarkdown(html, { baseUrl = "" } = {}) {
  const root = parseHtml(html);
  const titleNode = findAll(root, (c) => c.tag === "title")[0];
  let title = titleNode ? collapse(decodeEntities((titleNode.children || []).join(""))).trim() : "";
  let canonical = "";
  for (const link of findAll(root, (c) => c.tag === "link")) {
    if (/\bcanonical\b/i.test(link.attrs.rel || "") && link.attrs.href) { canonical = resolveUrl(link.attrs.href, baseUrl); break; }
  }
  const body = findAll(root, (c) => c.tag === "body")[0] || root;
  const markdown = tidyMarkdown(render(body, { base: baseUrl }));
  if (!title) {
    const h1 = findAll(body, (c) => c.tag === "h1")[0];
    if (h1) title = collapse(textOf(h1)).trim();
  }
  return { title, canonicalUrl: canonical || baseUrl || "", markdown };
}

// ---------------------------------------------------------------------------
// HTTP 402 x402 pointer
// ---------------------------------------------------------------------------

function tryJson(s) { try { return JSON.parse(s); } catch { return null; } }

function decodeB64Json(v) {
  if (typeof v !== "string" || !v.trim()) return null;
  const s = v.trim();
  if (s.startsWith("{")) return tryJson(s);
  for (const enc of ["base64", "base64url"]) {
    const j = tryJson(Buffer.from(s, enc).toString("utf8"));
    if (j && typeof j === "object") return j;
  }
  return null;
}

function formatUsdc(atomic) {
  try {
    const n = BigInt(atomic);
    const whole = n / 1000000n, frac = (n % 1000000n).toString().padStart(6, "0").replace(/0+$/, "");
    return whole.toString() + (frac ? "." + frac : "");
  } catch { return null; }
}

function findKey(obj, keys, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 6) return undefined;
  for (const k of keys) if (obj[k] !== undefined) return obj[k];
  for (const v of Object.values(obj)) {
    if (Array.isArray(v)) { for (const x of v) { const r = findKey(x, keys, depth + 1); if (r !== undefined) return r; } }
    else if (v && typeof v === "object") { const r = findKey(v, keys, depth + 1); if (r !== undefined) return r; }
  }
  return undefined;
}

export function extract402(headers, bodyText, pageUrl) {
  const hget = (k) => { const v = headers[k]; return Array.isArray(v) ? v[0] : v; };
  const headerJson = decodeB64Json(hget("payment-required")) || decodeB64Json(hget("x-payment-required"));
  const bodyJson = tryJson(bodyText);
  const sources = [headerJson, bodyJson].filter((x) => x && typeof x === "object");
  const versions = new Set();
  for (const s of sources) if (s.x402Version !== undefined) versions.add(Number(s.x402Version));
  const accepts = [];
  const seen = new Set();
  for (const s of sources) {
    for (const a of Array.isArray(s.accepts) ? s.accepts : []) {
      if (!a || typeof a !== "object") continue;
      const atomic = a.amount ?? a.maxAmountRequired;
      const key = [a.scheme, a.network, atomic, a.payTo].join("|");
      if (seen.has(key)) continue;
      seen.add(key);
      const asset = a.asset || null;
      const isUsdc = (asset && asset.toLowerCase() === BASE_USDC_ASSET.toLowerCase()) || /usdc/i.test(a.extra?.name || "");
      accepts.push({
        scheme: a.scheme || null,
        network: a.network || null,
        amount_atomic: atomic !== undefined ? String(atomic) : null,
        amount_usdc: isUsdc && atomic !== undefined ? formatUsdc(atomic) : null,
        asset,
        asset_symbol: isUsdc ? "USDC" : (a.extra?.name || null),
        pay_to: a.payTo || null,
        pay_to_is_treasury: typeof a.payTo === "string" && a.payTo.toLowerCase() === BASE_USDC_TREASURY.toLowerCase(),
        max_timeout_seconds: a.maxTimeoutSeconds ?? null,
        resource: a.resource || (typeof s.resource === "string" ? s.resource : s.resource?.url) || pageUrl,
      });
    }
  }
  const bazaar = sources.map((s) => s.extensions?.bazaar).find(Boolean) || null;
  const facilitator = sources.map((s) => findKey(s, ["facilitator", "facilitatorUrl", "facilitator_url"])).find((x) => typeof x === "string") || null;
  let buy = sources.map((s) => findKey(s, ["buy_url", "buyUrl"])).find((x) => typeof x === "string") || null;
  if (!buy && bodyText && !bodyJson) {
    const m = bodyText.match(/href=["'](https:\/\/[^"']*(?:buy|checkout|stripe)[^"']*)["']/i);
    if (m) buy = decodeEntities(m[1]);
  }
  let buyUrl = null;
  if (buy) { try { const u = new URL(buy); if (u.protocol === "https:") buyUrl = u.href; } catch {} }
  let card = null;
  const cardRaw = sources.map((s) => findKey(s, ["card", "stripe", "card_checkout", "usd_fallback"])).find((x) => x && typeof x === "object");
  if (cardRaw) {
    const price = cardRaw.price_usd ?? cardRaw.amount_usd ?? cardRaw.usd ?? cardRaw.price ?? null;
    card = { price_usd: price !== null ? String(price) : null, buy_url: typeof (cardRaw.buy_url || cardRaw.url) === "string" ? (cardRaw.buy_url || cardRaw.url) : null };
    if (!buyUrl && card.buy_url && /^https:\/\//.test(card.buy_url)) buyUrl = card.buy_url;
  }
  return {
    x402_versions: [...versions].sort(),
    source: headerJson ? "PAYMENT-REQUIRED header" : bodyJson ? "JSON body" : "none",
    accepts,
    bazaar: bazaar ? { present: true, has_input: Boolean(bazaar.info?.input), has_schema: Boolean(bazaar.schema) } : { present: false },
    facilitator,
    buy_url: buyUrl,
    card,
  };
}

export function format402Text(r) {
  const lines = ["HTTP 402 Payment Required: " + r.url, "x402 versions: " + (r.payment.x402_versions.join(", ") || "unknown") + " (" + r.payment.source + ")"];
  r.payment.accepts.forEach((a, i) => {
    lines.push("option " + (i + 1) + ":");
    lines.push("  payTo: " + (a.pay_to || "unknown") + (a.pay_to_is_treasury ? " (Base USDC treasury)" : ""));
    lines.push("  amount: " + (a.amount_atomic || "unknown") + " atomic" + (a.amount_usdc ? " (" + a.amount_usdc + " " + (a.asset_symbol || "USDC") + ")" : a.asset_symbol ? " " + a.asset_symbol : ""));
    lines.push("  network: " + (a.network || "unknown"));
    if (a.asset) lines.push("  asset: " + a.asset);
  });
  lines.push("bazaar discovery: " + (r.payment.bazaar.present ? "extensions.bazaar present" : "not advertised"));
  if (r.payment.facilitator) lines.push("facilitator: " + r.payment.facilitator);
  if (r.payment.buy_url) lines.push("card checkout: " + r.payment.buy_url);
  if (r.payment.card && r.payment.card.price_usd) lines.push("card price: " + r.payment.card.price_usd + " USD");
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// High level operations
// ---------------------------------------------------------------------------

function charsetOf(ct) {
  const m = /charset\s*=\s*"?([\w-]+)/i.exec(ct || "");
  return m ? m[1].toLowerCase() : "utf-8";
}

function decodeBody(buf, ct) {
  try { return new TextDecoder(charsetOf(ct)).decode(buf); } catch { return buf.toString("utf8"); }
}

export async function fetchPage(url, opts = {}) {
  const res = await safeFetch(url, opts);
  const ct = String(res.headers["content-type"] || "");
  const text = decodeBody(res.body, ct);
  const base = { url, final_url: res.finalUrl, status: res.status, content_type: ct || null, redirects: res.hops.slice(1) };
  if (res.status === 402) {
    return { ok: false, ...base, error: "PAYMENT_REQUIRED", payment: extract402(res.headers, text, res.finalUrl) };
  }
  if (res.status < 200 || res.status >= 300) {
    return { ok: false, ...base, error: "HTTP_ERROR", message: "Server returned HTTP " + res.status };
  }
  const mime = ct.split(";")[0].trim().toLowerCase();
  let title = "", canonicalUrl = res.finalUrl, md, format;
  if (mime === "text/markdown" || mime === "text/x-markdown") {
    md = text.replace(/\r\n?/g, "\n");
    if (!md.endsWith("\n")) md += "\n";
    const h = md.match(/^#\s+(.+)$/m);
    title = h ? h[1].trim() : "";
    format = "markdown";
  } else if (mime === "text/html" || mime === "application/xhtml+xml" || (!mime && /^\s*</.test(text))) {
    const conv = htmlToMarkdown(text, { baseUrl: res.finalUrl });
    md = conv.markdown; title = conv.title; canonicalUrl = conv.canonicalUrl;
    format = "html";
  } else if (mime.startsWith("text/") || mime === "application/json" || !mime) {
    md = text.replace(/\r\n?/g, "\n");
    if (!md.endsWith("\n")) md += "\n";
    format = "text";
  } else {
    return { ok: false, ...base, error: "FETCH_ERROR", message: "Content type " + mime + " is not text" };
  }
  const t = truncateMarkdown(md, opts.maxChars);
  return { ok: true, ...base, format, title, canonical_url: canonicalUrl, word_count: wordCount(t.markdown), char_count: t.markdown.length, truncated: t.truncated, markdown: t.markdown };
}
