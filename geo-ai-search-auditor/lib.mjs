// geo-ai-search-auditor library. Zero dependencies, Node 22 built-ins only.
// Read-only Generative Engine Optimization (GEO) audit: llms.txt, llms-full.txt, robots.txt AI crawler
// rules, sitemap.xml, and homepage structured data, with a 0 to 100 GEO score and prioritized fixes.
import net from "node:net";
import { domainToASCII } from "node:url";

export const VERSION = "0.9.0";
export const QA_HEADER = { "x-pilot-qa": "1", "user-agent": "geo-ai-search-auditor/" + VERSION };
export const DEFAULT_MIN_SCORE = 60;
export const AI_CRAWLERS = ["GPTBot", "OAI-SearchBot", "ClaudeBot", "Claude-SearchBot", "PerplexityBot", "Google-Extended", "CCBot", "Applebot-Extended"];
export const KEY_SCHEMA_TYPES = ["Organization", "SoftwareApplication", "FAQPage", "WebSite"];
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_REDIRECTS = 5;

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

// ---------------------------------------------------------------------------
// Target normalization
// ---------------------------------------------------------------------------

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Accept a bare domain, host:port, or http(s) URL. Returns { origin, host, input }. */
export function normalizeTarget(input) {
  if (typeof input !== "string" || !input.trim()) throw new UsageError("missing <domain-or-url>");
  let s = input.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    if (!/^https?:\/\//i.test(s)) throw new UsageError("unsupported URL scheme in " + input + " (use http or https)");
  } else {
    s = "https://" + s;
  }
  let u;
  try { u = new URL(s); } catch { throw new UsageError("invalid URL: " + input); }
  const host = u.hostname.toLowerCase();
  if (!host) throw new UsageError("invalid target: empty hostname");
  const bare = host.startsWith("[") ? host.slice(1, -1) : host;
  if (!net.isIP(bare)) {
    const ascii = domainToASCII(bare);
    if (!ascii) throw new UsageError("invalid hostname: " + host);
    if (ascii !== "localhost") {
      const labels = ascii.split(".");
      if (labels.length < 2) throw new UsageError("invalid domain: " + ascii + " (a domain needs at least two labels)");
      for (const l of labels) if (!LABEL.test(l)) throw new UsageError("invalid domain: " + ascii + " (bad label " + JSON.stringify(l) + ")");
    }
  }
  return { origin: u.origin, host: u.host, input: input.trim() };
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

async function readLimited(res, max = MAX_BYTES) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size >= max) { try { await reader.cancel(); } catch {} break; }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).subarray(0, max).toString("utf8");
}

/** GET a URL, following up to MAX_REDIRECTS redirects, with the QA header on every hop. */
export async function probe(url, { timeoutMs = 10000, fetchImpl = fetch } = {}) {
  const started = Date.now();
  const redirects = [];
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res;
    try {
      res = await fetchImpl(current, { method: "GET", redirect: "manual", headers: { ...QA_HEADER, accept: "text/html,text/plain,application/xml,text/xml,*/*;q=0.5" }, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const msg = e?.name === "TimeoutError" ? "timed out after " + timeoutMs + " ms" : String(e?.cause?.code ?? e?.message ?? e);
      return { url, finalUrl: current, ok: false, status: 0, error: msg, redirects, ms: Date.now() - started, text: "", contentType: null };
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      redirects.push({ from: current, status: res.status, to: new URL(res.headers.get("location"), current).href });
      try { await res.body?.cancel(); } catch {}
      current = redirects.at(-1).to;
      continue;
    }
    let text = "";
    try { text = await readLimited(res); } catch (e) { return { url, finalUrl: current, ok: false, status: res.status, error: "read failed: " + e.message, redirects, ms: Date.now() - started, text: "", contentType: res.headers.get("content-type") }; }
    return { url, finalUrl: current, ok: res.status >= 200 && res.status < 300, status: res.status, redirects, ms: Date.now() - started, text, contentType: res.headers.get("content-type"), headers: Object.fromEntries(res.headers) };
  }
  return { url, finalUrl: current, ok: false, status: 0, error: "more than " + MAX_REDIRECTS + " redirects", redirects, ms: Date.now() - started, text: "", contentType: null };
}

const looksHtml = (text, contentType) => /text\/html/i.test(contentType ?? "") || /^\s*(<!doctype html|<html\b)/i.test(text);

// ---------------------------------------------------------------------------
// robots.txt
// ---------------------------------------------------------------------------

export function parseRobots(text) {
  const groups = [];
  const sitemaps = [];
  let current = null;
  let sawRule = false;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const i = line.indexOf(":");
    if (!line || i < 0) continue;
    const key = line.slice(0, i).trim().toLowerCase();
    const value = line.slice(i + 1).trim();
    if (key === "sitemap") { if (value) sitemaps.push(value); continue; }
    if (key === "user-agent") {
      if (!current || sawRule) { current = { agents: [], rules: [] }; groups.push(current); sawRule = false; }
      if (value) current.agents.push(value.toLowerCase());
      continue;
    }
    if ((key === "allow" || key === "disallow") && current) {
      sawRule = true;
      current.rules.push({ type: key, path: value });
    }
  }
  return { groups, sitemaps };
}

function patternRegex(pattern) {
  const anchored = pattern.endsWith("$");
  const body = (anchored ? pattern.slice(0, -1) : pattern).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp("^" + body + (anchored ? "$" : ""));
}

/** RFC 9309 style decision for a path: longest matching rule wins, Allow wins ties. Empty Disallow allows. */
export function robotsDecision(rules, path = "/") {
  let best = null;
  for (const r of rules) {
    if (!r.path) continue;
    let re;
    try { re = patternRegex(r.path); } catch { continue; }
    if (!re.test(path)) continue;
    const len = r.path.length;
    if (!best || len > best.len || (len === best.len && r.type === "allow")) best = { ...r, len };
  }
  if (!best) return { allowed: true, rule: null };
  return { allowed: best.type === "allow", rule: (best.type === "allow" ? "Allow: " : "Disallow: ") + best.path };
}

export function analyzeRobots(res) {
  const present = res.ok && !looksHtml(res.text, res.contentType);
  const out = { present, status: res.status, url: res.finalUrl ?? res.url, sitemaps: [], crawlers: {}, allowedCount: 0, blockedCount: 0 };
  const { groups, sitemaps } = present ? parseRobots(res.text) : { groups: [], sitemaps: [] };
  out.sitemaps = sitemaps;
  const wildcard = groups.filter((g) => g.agents.includes("*")).flatMap((g) => g.rules);
  for (const bot of AI_CRAWLERS) {
    const specific = groups.filter((g) => g.agents.includes(bot.toLowerCase()));
    const rules = specific.length ? specific.flatMap((g) => g.rules) : wildcard;
    const group = specific.length ? bot : wildcard.length ? "*" : "default";
    const d = robotsDecision(rules, "/");
    out.crawlers[bot] = { status: d.allowed ? "allowed" : "blocked", group, rule: d.rule ?? "none (default allow)" };
    if (d.allowed) out.allowedCount++; else out.blockedCount++;
  }
  return out;
}

// ---------------------------------------------------------------------------
// llms.txt
// ---------------------------------------------------------------------------

export function analyzeLlms(res, name = "llms.txt") {
  const html = res.ok && looksHtml(res.text, res.contentType);
  const present = res.ok && !html && res.text.trim().length > 0;
  const out = { name, present, status: res.status, url: res.finalUrl ?? res.url, servedAsHtml: html, bytes: present ? Buffer.byteLength(res.text) : 0, h1: null, hasBlockquote: false, sections: [], linkCount: 0, links: [] };
  if (!present) return out;
  const lines = res.text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const h1 = lines.find((l) => /^#\s+\S/.test(l));
  out.h1 = h1 ? h1.replace(/^#\s+/, "").trim() : null;
  out.h1IsFirstContent = Boolean(lines.find((l) => l.trim()) && /^#\s+\S/.test(lines.find((l) => l.trim())));
  out.hasBlockquote = lines.some((l) => /^>\s*\S/.test(l));
  out.sections = lines.filter((l) => /^##\s+\S/.test(l)).map((l) => l.replace(/^##\s+/, "").trim());
  const links = [...res.text.matchAll(/\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map((m) => ({ text: m[1], href: m[2] }));
  out.linkCount = links.length;
  out.links = links.slice(0, 50);
  return out;
}

// ---------------------------------------------------------------------------
// sitemap.xml
// ---------------------------------------------------------------------------

export function analyzeSitemap(res) {
  const text = res.text ?? "";
  const isIndex = /<sitemapindex[\s>]/i.test(text);
  const isUrlset = /<urlset[\s>]/i.test(text);
  const present = res.ok && (isIndex || isUrlset);
  const locs = present ? (text.match(/<loc\b[^>]*>\s*[^<\s][^<]*<\/loc>/gi) ?? []).length : 0;
  return { present, status: res.status, url: res.finalUrl ?? res.url, kind: present ? (isIndex ? "sitemapindex" : "urlset") : null, locCount: locs, hasLastmod: present && /<lastmod\b[^>]*>\s*[^<]+<\/lastmod>/i.test(text) };
}

// ---------------------------------------------------------------------------
// Homepage HTML
// ---------------------------------------------------------------------------

function attrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) out[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4];
  return out;
}

function decodeEntities(s) {
  return String(s ?? "").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/\s+/g, " ").trim();
}

function collectTypes(node, types, ctx) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const n of node) collectTypes(n, types, ctx); return; }
  if (node["@context"] != null) ctx.has = true;
  const t = node["@type"];
  for (const v of Array.isArray(t) ? t : [t]) if (typeof v === "string" && v.trim()) types.add(v.trim().replace(/^https?:\/\/schema\.org\//, ""));
  for (const v of Object.values(node)) if (v && typeof v === "object") collectTypes(v, types, ctx);
}

export function extractJsonLd(html) {
  const blocks = [];
  const types = new Set();
  let i = 0;
  for (const m of String(html ?? "").matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const a = attrs("<script " + m[1] + ">");
    if (!/^application\/ld\+json\b/i.test((a.type ?? "").trim())) continue;
    i++;
    const raw = m[2].trim().replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "").trim();
    const ctx = { has: false };
    try {
      const parsed = JSON.parse(raw);
      const bt = new Set();
      collectTypes(parsed, bt, ctx);
      for (const t of bt) types.add(t);
      const topContext = Array.isArray(parsed) ? parsed.some((p) => p && p["@context"] != null) : parsed?.["@context"] != null;
      blocks.push({ index: i, valid: true, hasContext: topContext || ctx.has, types: [...bt].sort() });
    } catch (e) {
      blocks.push({ index: i, valid: false, hasContext: false, types: [], error: e.message });
    }
  }
  return { blockCount: blocks.length, validCount: blocks.filter((b) => b.valid).length, invalidCount: blocks.filter((b) => !b.valid).length, withContext: blocks.filter((b) => b.valid && b.hasContext).length, types: [...types].sort(), blocks };
}

export function analyzeHomepage(res) {
  const html = res.text ?? "";
  const out = { ok: res.ok, status: res.status, url: res.finalUrl ?? res.url, error: res.error ?? null, title: null, metaDescription: null, canonical: null, openGraph: {}, lang: null, jsonLd: null, dashes: { em: 0, en: 0, total: 0 } };
  if (!res.ok) return out;
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  out.title = title ? decodeEntities(title[1]) : null;
  const htmlTag = /<html\b([^>]*)>/i.exec(html);
  out.lang = htmlTag ? attrs("<html " + htmlTag[1] + ">").lang ?? null : null;
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    const key = (a.name ?? a.property ?? "").toLowerCase();
    if (key === "description" && out.metaDescription == null) out.metaDescription = decodeEntities(a.content ?? "");
    if (key.startsWith("og:") && a.content != null) out.openGraph[key] = decodeEntities(a.content);
  }
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    if ((a.rel ?? "").toLowerCase().split(/\s+/).includes("canonical") && a.href) { out.canonical = a.href.trim(); break; }
  }
  out.jsonLd = extractJsonLd(html);
  const em = (html.match(/\u2014/g) ?? []).length;
  const en = (html.match(/\u2013/g) ?? []).length;
  out.dashes = { em, en, total: em + en };
  return out;
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

export function scoreGeo(a) {
  const b = {};
  // llms.txt: 20
  let llms = 0;
  if (a.llms.present) {
    llms += 8;
    if (a.llms.h1) llms += 4;
    if (a.llms.hasBlockquote) llms += 3;
    if (a.llms.sections.length) llms += 3;
    if (a.llms.linkCount) llms += 2;
  }
  b.llmsTxt = llms;
  // llms-full.txt: 5
  b.llmsFullTxt = a.llmsFull.present ? 5 : 0;
  // robots and AI crawlers: 20
  b.aiCrawlers = (a.robots.present ? 4 : 0) + a.robots.allowedCount * 2;
  // sitemap: 10
  let sm = 0;
  if (a.sitemap.present) { sm += 6; if (a.sitemap.locCount) sm += 3; if (a.sitemap.hasLastmod) sm += 1; }
  else if (a.robots.sitemaps.length) sm += 3;
  b.sitemap = sm;
  // homepage structured data and metadata: 45
  const h = a.homepage;
  let hp = 0;
  if (h.ok) {
    hp += 5;
    const j = h.jsonLd;
    if (j.validCount) hp += 6;
    if (j.withContext) hp += 3;
    const key = j.types.filter((t) => KEY_SCHEMA_TYPES.includes(t)).length;
    hp += Math.min(9, key * 3);
    if (h.canonical) hp += 6;
    if (h.metaDescription) hp += 5;
    if (h.openGraph["og:title"]) hp += 3;
    if (h.openGraph["og:description"]) hp += 3;
    if (h.dashes.total === 0) hp += 5;
  }
  b.homepage = hp;
  const total = Object.values(b).reduce((x, y) => x + y, 0);
  return { score: Math.max(0, Math.min(100, total)), breakdown: { ...b, max: { llmsTxt: 20, llmsFullTxt: 5, aiCrawlers: 20, sitemap: 10, homepage: 45 } } };
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

export async function audit(options) {
  const target = normalizeTarget(options.target);
  const timeoutMs = options.timeoutMs ?? 10000;
  const minScore = options.minScore ?? DEFAULT_MIN_SCORE;
  const fetchImpl = options.fetchImpl ?? fetch;
  const o = target.origin;
  const [home, llms, llmsFull, robots, sitemap] = await Promise.all([
    probe(o + "/", { timeoutMs, fetchImpl }),
    probe(o + "/llms.txt", { timeoutMs, fetchImpl }),
    probe(o + "/llms-full.txt", { timeoutMs, fetchImpl }),
    probe(o + "/robots.txt", { timeoutMs, fetchImpl }),
    probe(o + "/sitemap.xml", { timeoutMs, fetchImpl }),
  ]);
  const a = {
    homepage: analyzeHomepage(home),
    llms: analyzeLlms(llms, "llms.txt"),
    llmsFull: analyzeLlms(llmsFull, "llms-full.txt"),
    robots: analyzeRobots(robots),
    sitemap: analyzeSitemap(sitemap),
  };
  // Sitemap fallback: robots.txt Sitemap directives that point at the same origin.
  if (!a.sitemap.present) {
    for (const sm of a.robots.sitemaps) {
      let u;
      try { u = new URL(sm, o); } catch { continue; }
      if (u.origin !== o || u.pathname === "/sitemap.xml") continue;
      const alt = analyzeSitemap(await probe(u.href, { timeoutMs, fetchImpl }));
      if (alt.present) { a.sitemap = { ...alt, viaRobots: true }; break; }
    }
  }

  const findings = [];
  const fixes = [];
  const add = (severity, code, message) => findings.push({ severity, code, message });
  const fix = (priority, area, action) => fixes.push({ priority, area, action });

  const h = a.homepage;
  if (!h.ok) {
    add("fail", "HOMEPAGE_UNREACHABLE", "Homepage " + o + "/ returned " + (h.status || "no response") + (h.error ? " (" + h.error + ")" : "") + ".");
    fix(1, "homepage", "Serve the homepage at " + o + "/ with HTTP 200.");
  } else {
    add("pass", "HOMEPAGE_OK", "Homepage returned HTTP " + h.status + (h.title ? " with title " + JSON.stringify(h.title) : "") + ".");
    const j = h.jsonLd;
    if (!j.blockCount) {
      add("warn", "JSONLD_MISSING", "Homepage has no JSON-LD structured data.");
      fix(2, "structured-data", "Add a JSON-LD block with @context https://schema.org and @type Organization plus WebSite to the homepage.");
    } else {
      if (j.invalidCount) {
        add("warn", "JSONLD_INVALID", j.invalidCount + " of " + j.blockCount + " JSON-LD blocks are not valid JSON.");
        fix(2, "structured-data", "Fix JSON syntax in the invalid JSON-LD blocks: " + j.blocks.filter((x) => !x.valid).map((x) => "block " + x.index + " (" + x.error + ")").join("; ") + ".");
      }
      if (j.validCount) add("pass", "JSONLD_VALID", j.validCount + " valid JSON-LD block" + (j.validCount === 1 ? "" : "s") + " with types " + (j.types.join(", ") || "(none)") + ".");
      if (j.validCount && !j.withContext) {
        add("warn", "JSONLD_NO_CONTEXT", "JSON-LD blocks have no @context.");
        fix(3, "structured-data", "Add \"@context\": \"https://schema.org\" to each JSON-LD block.");
      }
      const missing = KEY_SCHEMA_TYPES.filter((t) => !j.types.includes(t));
      if (j.validCount && !KEY_SCHEMA_TYPES.some((t) => j.types.includes(t))) {
        add("warn", "JSONLD_NO_KEY_TYPE", "JSON-LD has none of " + KEY_SCHEMA_TYPES.join(", ") + ".");
        fix(2, "structured-data", "Add Organization or WebSite JSON-LD, plus SoftwareApplication or FAQPage where they describe the page.");
      } else if (j.validCount && missing.length) add("info", "JSONLD_TYPES", "JSON-LD types present: " + j.types.join(", ") + ". Also useful: " + missing.join(", ") + ".");
    }
    if (h.canonical) add("pass", "CANONICAL_PRESENT", "Canonical link: " + h.canonical + ".");
    else { add("warn", "CANONICAL_MISSING", "Homepage has no canonical link."); fix(3, "metadata", "Add <link rel=\"canonical\" href=\"" + o + "/\"> to the homepage head."); }
    if (h.metaDescription) add("pass", "META_DESCRIPTION", "Meta description is present (" + h.metaDescription.length + " characters).");
    else { add("warn", "META_DESCRIPTION_MISSING", "Homepage has no meta description."); fix(3, "metadata", "Add a meta description that states what the site offers in one or two sentences."); }
    if (h.openGraph["og:title"] && h.openGraph["og:description"]) add("pass", "OPENGRAPH_PRESENT", "OpenGraph og:title and og:description are present.");
    else { add("warn", "OPENGRAPH_INCOMPLETE", "OpenGraph is missing " + ["og:title", "og:description"].filter((k) => !h.openGraph[k]).join(" and ") + "."); fix(4, "metadata", "Add og:title, og:description, og:url, and og:image meta tags."); }
    if (h.dashes.total === 0) add("pass", "DASHES_CLEAN", "Homepage contains zero em dashes and zero en dashes.");
    else { add("warn", "DASHES_FOUND", "Homepage contains " + h.dashes.em + " em dash and " + h.dashes.en + " en dash characters."); fix(4, "copy", "Replace em and en dashes in homepage copy with commas, periods, or the word to."); }
  }

  const l = a.llms;
  if (!l.present) {
    add("warn", "LLMS_TXT_MISSING", "/llms.txt returned " + (l.status || "no response") + (l.servedAsHtml ? " as an HTML page" : "") + ".");
    fix(2, "llms.txt", "Publish " + o + "/llms.txt as Markdown: an H1 site name, a blockquote summary, and H2 sections of markdown links to key pages.");
  } else {
    add("pass", "LLMS_TXT_PRESENT", "/llms.txt is published (" + l.bytes + " bytes).");
    if (l.h1) add("pass", "LLMS_TXT_H1", "/llms.txt H1 title: " + JSON.stringify(l.h1) + ".");
    else { add("warn", "LLMS_TXT_NO_H1", "/llms.txt has no H1 title."); fix(3, "llms.txt", "Start /llms.txt with an H1 line naming the site."); }
    if (l.hasBlockquote) add("pass", "LLMS_TXT_SUMMARY", "/llms.txt has a blockquote summary.");
    else { add("warn", "LLMS_TXT_NO_SUMMARY", "/llms.txt has no blockquote summary."); fix(3, "llms.txt", "Add a blockquote line (> summary) under the H1 of /llms.txt."); }
    if (l.sections.length) add("pass", "LLMS_TXT_SECTIONS", "/llms.txt has " + l.sections.length + " H2 section" + (l.sections.length === 1 ? "" : "s") + ".");
    else { add("warn", "LLMS_TXT_NO_SECTIONS", "/llms.txt has no H2 sections."); fix(4, "llms.txt", "Group /llms.txt links under H2 sections such as Docs, Products, and Optional."); }
    if (l.linkCount) add("pass", "LLMS_TXT_LINKS", "/llms.txt has " + l.linkCount + " markdown link" + (l.linkCount === 1 ? "" : "s") + ".");
    else { add("warn", "LLMS_TXT_NO_LINKS", "/llms.txt has no markdown links."); fix(3, "llms.txt", "List key pages in /llms.txt as markdown links: - [Title](https://...): description."); }
  }
  if (a.llmsFull.present) add("pass", "LLMS_FULL_PRESENT", "/llms-full.txt is published (" + a.llmsFull.bytes + " bytes).");
  else { add("info", "LLMS_FULL_MISSING", "/llms-full.txt returned " + (a.llmsFull.status || "no response") + "."); fix(5, "llms-full.txt", "Optionally publish " + o + "/llms-full.txt with the full Markdown content of key pages."); }

  const rb = a.robots;
  if (rb.present) add("pass", "ROBOTS_PRESENT", "/robots.txt is published" + (rb.sitemaps.length ? " and declares " + rb.sitemaps.length + " sitemap" + (rb.sitemaps.length === 1 ? "" : "s") : "") + ".");
  else { add("info", "ROBOTS_MISSING", "/robots.txt returned " + (robots.status || "no response") + "; crawlers treat the site as fully allowed."); fix(5, "robots.txt", "Publish " + o + "/robots.txt that allows AI search crawlers and lists the sitemap."); }
  const blocked = AI_CRAWLERS.filter((bot) => rb.crawlers[bot].status === "blocked");
  if (blocked.length) {
    add("warn", "AI_CRAWLERS_BLOCKED", blocked.length + " AI crawler" + (blocked.length === 1 ? " is" : "s are") + " blocked from /: " + blocked.join(", ") + ".");
    fix(1, "robots.txt", "Allow " + blocked.join(", ") + " in /robots.txt by removing their Disallow: / rules or adding Allow: /.");
  } else add("pass", "AI_CRAWLERS_ALLOWED", "All " + AI_CRAWLERS.length + " AI crawlers can fetch /.");

  const sm = a.sitemap;
  if (sm.present) add("pass", "SITEMAP_PRESENT", "Sitemap (" + sm.kind + ") at " + sm.url + " lists " + sm.locCount + " loc entries" + (sm.hasLastmod ? " with lastmod" : "") + ".");
  else {
    add("warn", "SITEMAP_MISSING", "/sitemap.xml returned " + (sitemap.status || "no response") + " without a urlset or sitemapindex.");
    fix(3, "sitemap", "Publish " + o + "/sitemap.xml listing canonical URLs and reference it from robots.txt with a Sitemap line.");
  }

  const { score, breakdown } = scoreGeo(a);
  const verdict = !h.ok || score < 40 ? "FAIL" : score >= 80 ? "PASS" : "WARN";
  const order = { fail: 0, warn: 1, info: 2, pass: 3 };
  findings.sort((x, y) => order[x.severity] - order[y.severity]);
  fixes.sort((x, y) => x.priority - y.priority);
  return {
    ok: score >= minScore,
    tool: "geo-ai-search-auditor",
    version: VERSION,
    target: target.input,
    origin: o,
    score,
    minScore,
    verdict,
    exitCode: score >= minScore ? 0 : 1,
    breakdown,
    homepage: h,
    llmsTxt: l,
    llmsFullTxt: a.llmsFull,
    robots: rb,
    sitemap: sm,
    findings,
    fixes,
    checkedAt: new Date().toISOString(),
  };
}

export function formatText(r) {
  const L = [];
  L.push("geo-ai-search-auditor " + r.version + ": " + r.origin);
  L.push("Verdict: " + r.verdict + "   GEO score: " + r.score + "/100   Minimum: " + r.minScore + "   " + (r.ok ? "meets minimum" : "below minimum"));
  const b = r.breakdown;
  L.push("Breakdown: llms.txt " + b.llmsTxt + "/20, llms-full.txt " + b.llmsFullTxt + "/5, AI crawlers " + b.aiCrawlers + "/20, sitemap " + b.sitemap + "/10, homepage " + b.homepage + "/45");
  L.push("");
  L.push("Homepage:     " + (r.homepage.ok ? "HTTP " + r.homepage.status : "unreachable (" + (r.homepage.status || r.homepage.error) + ")"));
  if (r.homepage.ok) {
    L.push("  JSON-LD:    " + r.homepage.jsonLd.validCount + " valid of " + r.homepage.jsonLd.blockCount + " blocks; types: " + (r.homepage.jsonLd.types.join(", ") || "(none)"));
    L.push("  canonical:  " + (r.homepage.canonical ?? "(none)"));
    L.push("  meta desc:  " + (r.homepage.metaDescription ? "present" : "(none)"));
    L.push("  OpenGraph:  " + (Object.keys(r.homepage.openGraph).join(", ") || "(none)"));
    L.push("  dashes:     em " + r.homepage.dashes.em + ", en " + r.homepage.dashes.en);
  }
  L.push("llms.txt:     " + (r.llmsTxt.present ? "present, H1 " + (r.llmsTxt.h1 ? "yes" : "no") + ", summary " + (r.llmsTxt.hasBlockquote ? "yes" : "no") + ", H2 sections " + r.llmsTxt.sections.length + ", links " + r.llmsTxt.linkCount : "missing (HTTP " + r.llmsTxt.status + ")"));
  L.push("llms-full:    " + (r.llmsFullTxt.present ? "present" : "missing (HTTP " + r.llmsFullTxt.status + ")"));
  L.push("robots.txt:   " + (r.robots.present ? "present" : "missing (HTTP " + r.robots.status + ")"));
  for (const bot of AI_CRAWLERS) L.push("  " + bot.padEnd(19) + r.robots.crawlers[bot].status + "  [" + r.robots.crawlers[bot].group + ": " + r.robots.crawlers[bot].rule + "]");
  L.push("sitemap:      " + (r.sitemap.present ? r.sitemap.kind + ", " + r.sitemap.locCount + " loc entries" : "missing (HTTP " + r.sitemap.status + ")"));
  L.push("");
  L.push("Findings:");
  for (const f of r.findings) L.push("  [" + f.severity.toUpperCase().padEnd(4) + "] " + f.code + ": " + f.message);
  if (r.fixes.length) {
    L.push("");
    L.push("Prioritized fixes:");
    r.fixes.forEach((f, i) => L.push("  " + (i + 1) + ". [P" + f.priority + "] " + f.area + ": " + f.action));
  }
  return L.join("\n");
}
