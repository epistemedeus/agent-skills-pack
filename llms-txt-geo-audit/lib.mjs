// llms-txt-geo-audit core. Zero dependencies, Node 22 built-ins only.
// Read-only: fetches four public paths (or reads a local fixture directory) and grades them.

import { readFile, stat } from "node:fs/promises";
import path from "node:path";

export const TOOL = "llms-txt-geo-audit";
export const VERSION = "1.0.0";
export const DEFAULT_BOTS = ["GPTBot", "OAI-SearchBot", "ClaudeBot", "PerplexityBot", "Google-Extended"];
export const KNOWN_AI_BOTS = [...DEFAULT_BOTS, "Applebot-Extended", "CCBot"];
export const QA_HEADERS = Object.freeze({
  "X-Pilot-QA": "1",
  "User-Agent": TOOL + "/" + VERSION + " (+read-only GEO audit)",
  Accept: "*/*",
});

export const RULES = [
  ["GEO-LLMS-EXIST", "/llms.txt returns HTTP 200 with non-empty Markdown", 20],
  ["GEO-LLMS-STRUCT", "/llms.txt has an H1 heading, a blockquote summary, at least one Markdown link, and plain ASCII hyphens", 20],
  ["GEO-ROBOTS-EXIST", "/robots.txt returns HTTP 200", 10],
  ["GEO-ROBOTS-BOTS", "every target AI search crawler may crawl the site root", 20],
  ["GEO-SITEMAP", "/sitemap.xml returns HTTP 200 with a urlset or sitemapindex and at least one https loc", 15],
  ["GEO-JSONLD", "homepage has a JSON-LD block that parses with @context and @type", 15],
];

export class UsageError extends Error {}

const DASH_RE = /[\u2013\u2014]/;

// ---------- targets ----------

export async function resolveTarget(target) {
  if (!target || typeof target !== "string") throw new UsageError("missing target: pass an origin URL or a fixture directory");
  if (/^https?:\/\//i.test(target)) {
    let u;
    try { u = new URL(target); } catch { throw new UsageError("invalid URL: " + target); }
    return { mode: "http", origin: u.origin, label: u.origin };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) throw new UsageError("unsupported scheme in target: " + target);
  let st = null;
  try { st = await stat(target); } catch {}
  if (st) {
    if (!st.isDirectory()) throw new UsageError("fixture target is not a directory: " + target);
    return { mode: "fixture", dir: path.resolve(target), label: path.resolve(target) };
  }
  if (/^[a-z0-9.-]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(target)) {
    const u = new URL("https://" + target);
    return { mode: "http", origin: u.origin, label: u.origin };
  }
  throw new UsageError("target is neither an http(s) origin nor an existing directory: " + target);
}

async function fetchPath(origin, p, timeout) {
  const url = origin + p;
  try {
    const res = await fetch(url, {
      headers: QA_HEADERS,
      redirect: "follow",
      signal: AbortSignal.timeout(timeout),
    });
    const body = await res.text();
    return { status: res.status, body, url: res.url || url, error: null };
  } catch (e) {
    const cause = e && e.cause && e.cause.code ? e.cause.code : (e && e.name) || String(e);
    return { status: 0, body: "", url, error: String(cause) };
  }
}

async function readFixture(dir, names) {
  for (const n of names) {
    try {
      const body = await readFile(path.join(dir, n), "utf8");
      return { status: 200, body, url: path.join(dir, n), error: null };
    } catch {}
  }
  return { status: 404, body: "", url: path.join(dir, names[0]), error: null };
}

export async function loadResources(t, timeout = 15000) {
  if (t.mode === "fixture") {
    const [llms, robots, sitemap, home] = await Promise.all([
      readFixture(t.dir, ["llms.txt"]),
      readFixture(t.dir, ["robots.txt"]),
      readFixture(t.dir, ["sitemap.xml"]),
      readFixture(t.dir, ["index.html", "homepage.html", "index.htm"]),
    ]);
    return { llms, robots, sitemap, home };
  }
  const [llms, robots, sitemap, home] = await Promise.all([
    fetchPath(t.origin, "/llms.txt", timeout),
    fetchPath(t.origin, "/robots.txt", timeout),
    fetchPath(t.origin, "/sitemap.xml", timeout),
    fetchPath(t.origin, "/", timeout),
  ]);
  const errs = [llms, robots, sitemap, home].filter((r) => r.error);
  if (errs.length) throw new UsageError("request failed for " + errs.map((r) => r.url + " (" + r.error + ")").join(", "));
  return { llms, robots, sitemap, home };
}

// ---------- llms.txt ----------

export function checkLlms(r) {
  const text = r.body.replace(/^\uFEFF/, "");
  const exist = { id: "GEO-LLMS-EXIST", status: "pass", details: [] };
  const struct = { id: "GEO-LLMS-STRUCT", status: "pass", details: [] };
  if (r.status !== 200) {
    exist.status = "fail";
    exist.details.push("/llms.txt returned HTTP " + r.status);
  } else if (!text.trim()) {
    exist.status = "fail";
    exist.details.push("/llms.txt is empty");
  } else if (/^\s*<(!doctype|html)\b/i.test(text)) {
    exist.status = "fail";
    exist.details.push("/llms.txt returned HTML instead of Markdown");
  } else {
    exist.details.push("/llms.txt returned HTTP 200 with " + Buffer.byteLength(text) + " bytes of Markdown");
  }
  if (exist.status === "fail") {
    struct.status = "fail";
    struct.details.push("no /llms.txt content to check");
    return [exist, struct];
  }
  const lines = text.split(/\r?\n/);
  const h1 = lines.find((l) => /^#\s+\S/.test(l));
  const bq = lines.find((l) => /^>\s*\S/.test(l));
  const links = [...text.matchAll(/\[[^\]\n]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)];
  if (h1) struct.details.push("H1: " + h1.trim()); else { struct.status = "fail"; struct.details.push("missing H1 heading (# Title)"); }
  if (bq) struct.details.push("blockquote summary present"); else { struct.status = "fail"; struct.details.push("missing blockquote summary (> summary)"); }
  if (links.length) struct.details.push(links.length + " Markdown link(s)"); else { struct.status = "fail"; struct.details.push("no Markdown links of the form [label](url)"); }
  const dashLines = lines.map((l, i) => (DASH_RE.test(l) ? i + 1 : 0)).filter(Boolean);
  if (dashLines.length) { struct.status = "fail"; struct.details.push("em or en dash on line(s) " + dashLines.join(", ")); }
  else struct.details.push("no em or en dashes");
  return [exist, struct];
}

// ---------- robots.txt ----------

export function parseRobots(text) {
  const groups = [];
  const sitemaps = [];
  let cur = null;
  let inRules = false;
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const m = /^([A-Za-z_-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === "user-agent") {
      if (!cur || inRules) { cur = { agents: [], rules: [] }; groups.push(cur); inRules = false; }
      cur.agents.push(val.toLowerCase());
    } else if (key === "allow" || key === "disallow") {
      if (!cur) continue;
      inRules = true;
      cur.rules.push({ type: key, pattern: val });
    } else if (key === "sitemap") {
      sitemaps.push(val);
    }
  }
  return { groups, sitemaps };
}

function patternToRegex(pattern) {
  let p = pattern;
  let anchored = false;
  if (p.endsWith("$")) { anchored = true; p = p.slice(0, -1); }
  const body = p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp("^" + body + (anchored ? "$" : ""));
}

function patternLength(pattern) {
  return Buffer.byteLength(pattern.replace(/\$$/, ""));
}

// Longest matching rule wins; on equal length Allow wins (RFC 9309 and Google guidance).
export function pathAllowed(rules, p) {
  let best = null;
  for (const r of rules) {
    if (r.pattern === "") continue; // empty Disallow means allow everything
    if (!patternToRegex(r.pattern).test(p)) continue;
    const len = patternLength(r.pattern);
    if (!best || len > best.len || (len === best.len && r.type === "allow")) best = { ...r, len };
  }
  if (!best) return { allowed: true, rule: null };
  return { allowed: best.type === "allow", rule: best };
}

export function rulesForBot(groups, bot) {
  const b = bot.toLowerCase();
  const exact = groups.filter((g) => g.agents.includes(b));
  if (exact.length) return { source: "exact", rules: exact.flatMap((g) => g.rules) };
  // Product token prefix match, for example "Googlebot" also covers "Googlebot-News".
  const prefix = groups.filter((g) => g.agents.some((a) => a !== "*" && a.length >= 4 && b.startsWith(a)));
  if (prefix.length) return { source: "prefix", rules: prefix.flatMap((g) => g.rules) };
  const star = groups.filter((g) => g.agents.includes("*"));
  if (star.length) return { source: "wildcard", rules: star.flatMap((g) => g.rules) };
  return { source: "none", rules: [] };
}

export function checkRobots(r, bots) {
  const exist = { id: "GEO-ROBOTS-EXIST", status: "pass", details: [] };
  const botRule = { id: "GEO-ROBOTS-BOTS", status: "pass", details: [], bots: [] };
  if (r.status !== 200) {
    exist.status = "fail";
    exist.details.push("/robots.txt returned HTTP " + r.status);
    botRule.status = "fail";
    botRule.details.push("no /robots.txt to parse");
    return [exist, botRule, { sitemaps: [] }];
  }
  exist.details.push("/robots.txt returned HTTP 200");
  const parsed = parseRobots(/<html/i.test(r.body) ? "" : r.body);
  if (/<html/i.test(r.body)) exist.details.push("body looks like HTML, treated as empty robots rules");
  for (const bot of bots) {
    const { source, rules } = rulesForBot(parsed.groups, bot);
    const res = pathAllowed(rules, "/");
    botRule.bots.push({ bot, group: source, allowed: res.allowed, matchedRule: res.rule ? res.rule.type + ": " + res.rule.pattern : null });
    if (!res.allowed) {
      botRule.status = "fail";
      botRule.details.push(bot + " is blocked at / by " + source + " group rule " + res.rule.type + ": " + res.rule.pattern);
    } else {
      botRule.details.push(bot + " may crawl / (" + source + " group" + (res.rule ? ", " + res.rule.type + ": " + res.rule.pattern : "") + ")");
    }
  }
  botRule.details.push(parsed.sitemaps.length ? "Sitemap directive: " + parsed.sitemaps.join(", ") : "no Sitemap directive in robots.txt");
  return [exist, botRule, { sitemaps: parsed.sitemaps }];
}

// ---------- sitemap.xml ----------

function xmlWellFormed(xml) {
  const stack = [];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[^?]*\?>|<!DOCTYPE[^>]*>|<\/([A-Za-z_][\w:.-]*)\s*>|<([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  let last = 0;
  let m;
  while ((m = re.exec(xml))) {
    const between = xml.slice(last, m.index);
    if (between.includes("<")) return false;
    last = re.lastIndex;
    if (m[1]) {
      if (stack.pop() !== m[1]) return false;
    } else if (m[2] && !m[4]) {
      stack.push(m[2]);
    }
  }
  return !xml.slice(last).includes("<") && stack.length === 0;
}

export function checkSitemap(r) {
  const out = { id: "GEO-SITEMAP", status: "pass", details: [], locs: [], nonHttpsLocs: [] };
  if (r.status !== 200) {
    out.status = "fail";
    out.details.push("/sitemap.xml returned HTTP " + r.status);
    return out;
  }
  const xml = r.body.replace(/^\uFEFF/, "").trim();
  if (!xml) { out.status = "fail"; out.details.push("/sitemap.xml is empty"); return out; }
  const root = /<(?:[\w-]+:)?(urlset|sitemapindex)[\s>]/i.exec(xml);
  if (!root) { out.status = "fail"; out.details.push("no <urlset> or <sitemapindex> root element"); return out; }
  if (!xmlWellFormed(xml)) { out.status = "fail"; out.details.push("XML is not well formed"); return out; }
  const locs = [...xml.matchAll(/<(?:[\w-]+:)?loc\s*>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/(?:[\w-]+:)?loc\s*>/gi)].map((m) => m[1].trim());
  out.locs = locs;
  if (!locs.length) { out.status = "fail"; out.details.push("<" + root[1] + "> has no <loc> entries"); return out; }
  out.nonHttpsLocs = locs.filter((l) => !/^https:\/\//i.test(l));
  if (out.nonHttpsLocs.length) {
    out.status = "fail";
    out.details.push(out.nonHttpsLocs.length + " <loc> entr" + (out.nonHttpsLocs.length === 1 ? "y is" : "ies are") + " not https, first: " + out.nonHttpsLocs[0]);
  }
  if (out.status === "pass") out.details.push("<" + root[1] + "> with " + locs.length + " https <loc> entr" + (locs.length === 1 ? "y" : "ies"));
  return out;
}

// ---------- JSON-LD ----------

export function extractJsonLd(html) {
  const blocks = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const attrs = m[1];
    const t = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attrs);
    const type = t ? (t[1] ?? t[2] ?? t[3] ?? "").trim().toLowerCase() : "";
    if (type === "application/ld+json") blocks.push(m[2]);
  }
  return blocks;
}

function typesOf(v) {
  if (typeof v === "string" && v.trim()) return [v];
  if (Array.isArray(v)) return v.filter((x) => typeof x === "string" && x.trim());
  return [];
}

// Returns the @type values found when the node (or a @graph child) has @context and @type.
export function jsonLdTypes(node, inheritedContext = false) {
  const found = [];
  if (Array.isArray(node)) {
    for (const n of node) found.push(...jsonLdTypes(n, inheritedContext));
    return found;
  }
  if (!node || typeof node !== "object") return found;
  const hasCtx = inheritedContext || (node["@context"] !== undefined && node["@context"] !== null && node["@context"] !== "");
  if (!hasCtx) return found;
  found.push(...typesOf(node["@type"]));
  if (Array.isArray(node["@graph"])) for (const g of node["@graph"]) found.push(...jsonLdTypes(g, true));
  return found;
}

export function checkJsonLd(r) {
  const out = { id: "GEO-JSONLD", status: "pass", details: [], blocks: 0, validBlocks: 0, types: [] };
  if (r.status !== 200) {
    out.status = "fail";
    out.details.push("homepage returned HTTP " + r.status);
    return out;
  }
  const blocks = extractJsonLd(r.body);
  out.blocks = blocks.length;
  if (!blocks.length) {
    out.status = "fail";
    out.details.push('no <script type="application/ld+json"> block on the homepage');
    return out;
  }
  let invalid = 0;
  blocks.forEach((b, i) => {
    let parsed;
    try {
      parsed = JSON.parse(b.replace(/^\s*<!--/, "").replace(/-->\s*$/, "").replace(/^\s*<!\[CDATA\[/, "").replace(/\]\]>\s*$/, "").trim());
    } catch (e) {
      invalid++;
      out.details.push("JSON-LD block " + (i + 1) + " is not valid JSON: " + e.message);
      return;
    }
    const types = jsonLdTypes(parsed);
    if (types.length) { out.validBlocks++; out.types.push(...types); }
    else { invalid++; out.details.push("JSON-LD block " + (i + 1) + " parses but lacks @context or @type"); }
  });
  if (!out.validBlocks) out.status = "fail";
  else out.details.unshift(out.validBlocks + " of " + blocks.length + " JSON-LD block(s) valid, types: " + [...new Set(out.types)].join(", "));
  return out;
}

// ---------- audit ----------

export function parseBots(s) {
  if (s === undefined) return [...DEFAULT_BOTS];
  const bots = String(s).split(",").map((x) => x.trim()).filter(Boolean);
  if (!bots.length) throw new UsageError("--bots needs at least one crawler name");
  return [...new Set(bots)];
}

export async function audit(target, opts = {}) {
  const bots = Array.isArray(opts.bots) ? opts.bots : parseBots(opts.bots);
  const timeout = opts.timeout ?? 15000;
  if (!Number.isFinite(timeout) || timeout <= 0) throw new UsageError("--timeout must be a positive number of milliseconds");
  const t = await resolveTarget(target);
  const res = await loadResources(t, timeout);
  const [llmsExist, llmsStruct] = checkLlms(res.llms);
  const [robotsExist, robotsBots, robotsMeta] = checkRobots(res.robots, bots);
  const sitemap = checkSitemap(res.sitemap);
  const jsonld = checkJsonLd(res.home);
  const byId = Object.fromEntries([llmsExist, llmsStruct, robotsExist, robotsBots, sitemap, jsonld].map((x) => [x.id, x]));
  const rules = RULES.map(([id, description, weight]) => ({ id, description, weight, status: byId[id].status, details: byId[id].details }));
  const score = rules.reduce((s, r) => s + (r.status === "pass" ? r.weight : 0), 0);
  const failedRules = rules.filter((r) => r.status === "fail").map((r) => r.id);
  const verdict = failedRules.length ? "FAIL" : "PASS";
  return {
    tool: TOOL,
    version: VERSION,
    target: t.label,
    mode: t.mode,
    verdict,
    exitCode: verdict === "PASS" ? 0 : 1,
    score,
    bots,
    resources: {
      llms: { url: res.llms.url, status: res.llms.status },
      robots: { url: res.robots.url, status: res.robots.status, sitemapDirectives: robotsMeta.sitemaps },
      sitemap: { url: res.sitemap.url, status: res.sitemap.status, locCount: sitemap.locs.length },
      homepage: { url: res.home.url, status: res.home.status, jsonLdBlocks: jsonld.blocks },
    },
    crawlers: robotsBots.bots,
    rules,
    failedRules,
  };
}

export function formatText(rep) {
  const lines = [];
  lines.push(TOOL + " " + VERSION);
  lines.push("Target: " + rep.target + " (" + rep.mode + ")");
  lines.push("Verdict: " + rep.verdict + "  GEO score: " + rep.score + "/100");
  lines.push("");
  for (const r of rep.rules) {
    lines.push((r.status === "pass" ? "PASS" : "FAIL") + "  " + r.id.padEnd(17) + r.description + " (" + r.weight + " pts)");
    for (const d of r.details) lines.push("      " + d);
  }
  lines.push("");
  lines.push(rep.failedRules.length ? "Blockers: " + rep.failedRules.join(", ") : "All GEO checks passed.");
  return lines.join("\n") + "\n";
}
