// multi-web-search library: zero-dependency multi-source public search (Node 22 built-ins only).

export const VERSION = "1.0.0";

export const SOURCE_IDS = ["ddg", "wiki", "hn", "github"];

export const SOURCE_LABELS = {
  ddg: "DuckDuckGo",
  wiki: "Wikipedia",
  hn: "Hacker News",
  github: "GitHub",
};

export const DEFAULT_ENDPOINTS = {
  ddg: "https://html.duckduckgo.com/html/",
  wiki: "https://en.wikipedia.org/w/api.php",
  hn: "https://hn.algolia.com/api/v1/search",
  github: "https://api.github.com/search/repositories",
};

const ENV_KEYS = {
  ddg: "MWS_DDG_URL",
  wiki: "MWS_WIKI_URL",
  hn: "MWS_HN_URL",
  github: "MWS_GITHUB_URL",
};

export const DEFAULT_LIMIT = 5;
export const DEFAULT_TIMEOUT_MS = 10000;
const USER_AGENT = "multi-web-search/" + VERSION + " (+https://github.com/epistemedeus/agent-skills-pack)";
export const SNIPPET_MAX = 280;

export function truncate(text, max) {
  const t = String(text ?? "");
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const sp = cut.lastIndexOf(" ");
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,.;:]+$/, "") + "...";
}

const TRACKING_PARAMS = /^(utm_[a-z]+|fbclid|gclid|msclkid|ref_src|ref)$/i;

export function resolveEndpoints(env = process.env) {
  const out = {};
  for (const id of SOURCE_IDS) {
    const override = env[ENV_KEYS[id]];
    out[id] = override && override.trim() ? override.trim() : DEFAULT_ENDPOINTS[id];
  }
  return out;
}

export function parseSources(value) {
  if (value === undefined || value === null || value === true || String(value).trim() === "") {
    throw new UsageError("--sources needs a comma separated list from: " + SOURCE_IDS.join(", "));
  }
  const parts = String(value)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const bad = parts.filter((p) => !SOURCE_IDS.includes(p));
  if (bad.length) {
    throw new UsageError("Unknown source: " + bad.join(", ") + ". Choose from: " + SOURCE_IDS.join(", "));
  }
  return SOURCE_IDS.filter((id) => parts.includes(id));
}

export class UsageError extends Error {}

// ---------- HTML helpers ----------

const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "-", mdash: "-",
  hellip: "...", lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', copy: "(c)", reg: "(r)", trade: "(tm)",
};

export function decodeEntities(text) {
  return String(text ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, body) => {
    if (body[0] === "#") {
      const code = body[1].toLowerCase() === "x" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return m;
      const ch = String.fromCodePoint(code);
      return ch === "\u2013" || ch === "\u2014" ? "-" : ch;
    }
    const v = NAMED_ENTITIES[body.toLowerCase()];
    return v === undefined ? m : v;
  });
}

export function stripTags(html) {
  return decodeEntities(
    String(html ?? "")
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:!?%)\]])/g, "$1")
    .replace(/([(\[])\s+/g, "$1")
    .trim();
}

function cleanText(s) {
  return stripTags(s);
}

function attr(tag, name) {
  const re = new RegExp("\\b" + name + "\\s*=\\s*(\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", "i");
  const m = re.exec(tag);
  if (!m) return null;
  return m[2] ?? m[3] ?? m[4] ?? "";
}

function hasClass(tag, cls) {
  const c = attr(tag, "class");
  return !!c && c.split(/\s+/).includes(cls);
}

// ---------- DuckDuckGo ----------

export function unwrapDdgUrl(href) {
  let h = decodeEntities(String(href ?? "").trim());
  if (!h) return "";
  if (h.startsWith("//")) h = "https:" + h;
  else if (h.startsWith("/l/")) h = "https://duckduckgo.com" + h;
  try {
    const u = new URL(h);
    const target = u.searchParams.get("uddg");
    if (target && /(^|\.)duckduckgo\.com$/i.test(u.hostname)) return target;
    return u.toString();
  } catch {
    return h;
  }
}

export function parseDdgHtml(html) {
  const text = String(html ?? "");
  const anchors = [];
  const re = /<a\b[^>]*>/gi;
  let m;
  while ((m = re.exec(text))) {
    anchors.push({ index: m.index, end: m.index + m[0].length, tag: m[0] });
  }
  const results = [];
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    if (!hasClass(a.tag, "result__a")) continue;
    const href = attr(a.tag, "href") ?? "";
    const url = unwrapDdgUrl(href);
    const close = text.indexOf("</a>", a.end);
    const title = cleanText(text.slice(a.end, close === -1 ? a.end : close));
    let snippet = "";
    const nextResultIdx = (() => {
      for (let j = i + 1; j < anchors.length; j++) if (hasClass(anchors[j].tag, "result__a")) return anchors[j].index;
      return text.length;
    })();
    for (let j = i + 1; j < anchors.length && anchors[j].index < nextResultIdx; j++) {
      if (hasClass(anchors[j].tag, "result__snippet")) {
        const c2 = text.indexOf("</a>", anchors[j].end);
        snippet = cleanText(text.slice(anchors[j].end, c2 === -1 ? anchors[j].end : c2));
        break;
      }
    }
    if (!snippet) {
      const divRe = /<(div|span)\b[^>]*class\s*=\s*["'][^"']*\bresult__snippet\b[^"']*["'][^>]*>([\s\S]*?)<\/\1>/gi;
      divRe.lastIndex = a.end;
      const dm = divRe.exec(text);
      if (dm && dm.index < nextResultIdx) snippet = cleanText(dm[2]);
    }
    if (!/^https?:\/\//i.test(url)) continue;
    if (/\/y\.js\?|ad_domain=/i.test(href)) continue;
    results.push({ title: title || url, url, snippet });
  }
  return results;
}

// ---------- Wikipedia ----------

export function wikiArticleUrl(title, base = "https://en.wikipedia.org/wiki/") {
  return base + encodeURIComponent(String(title).trim().replace(/ /g, "_")).replace(/%2F/gi, "/");
}

export function parseWikiJson(data) {
  const hits = data && data.query && Array.isArray(data.query.search) ? data.query.search : [];
  return hits
    .filter((h) => h && typeof h.title === "string")
    .map((h) => ({
      title: h.title,
      url: wikiArticleUrl(h.title),
      snippet: cleanText(h.snippet ?? ""),
    }));
}

// ---------- Hacker News ----------

export function parseHnJson(data) {
  const hits = data && Array.isArray(data.hits) ? data.hits : [];
  return hits
    .filter((h) => h && (h.title || h.story_title))
    .map((h) => {
      const item = "https://news.ycombinator.com/item?id=" + encodeURIComponent(String(h.objectID ?? h.story_id ?? ""));
      return {
        title: h.title || h.story_title,
        url: h.url || h.story_url || item,
        snippet: truncate(cleanText(h.story_text || h.comment_text || ""), SNIPPET_MAX),
        hnUrl: item,
        points: Number.isFinite(h.points) ? h.points : 0,
        comments: Number.isFinite(h.num_comments) ? h.num_comments : 0,
        author: h.author ?? null,
      };
    });
}

// ---------- GitHub ----------

export function parseGithubJson(data) {
  const items = data && Array.isArray(data.items) ? data.items : [];
  return items
    .filter((it) => it && typeof it.html_url === "string")
    .map((it) => ({
      title: it.full_name || it.name || it.html_url,
      url: it.html_url,
      snippet: cleanText(it.description ?? ""),
      stars: Number.isFinite(it.stargazers_count) ? it.stargazers_count : 0,
      language: it.language ?? null,
    }));
}

// ---------- URL normalization and merge ----------

export function normalizeUrl(input) {
  try {
    const u = new URL(String(input));
    u.hash = "";
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    u.protocol = u.protocol.toLowerCase();
    if ((u.protocol === "https:" && u.port === "443") || (u.protocol === "http:" && u.port === "80")) u.port = "";
    if (u.protocol === "http:" && /(^|\.)wikipedia\.org$/.test(u.hostname)) u.protocol = "https:";
    for (const k of [...u.searchParams.keys()]) if (TRACKING_PARAMS.test(k)) u.searchParams.delete(k);
    u.searchParams.sort();
    let s = u.toString();
    if (u.pathname === "/" && !u.search) s = s.replace(/\/$/, "");
    if (u.pathname.length > 1 && u.pathname.endsWith("/")) {
      s = s.replace(/\/(\?|$)/, "$1");
    }
    return s;
  } catch {
    return String(input).trim().toLowerCase();
  }
}

export function mergeResults(perSource, order = SOURCE_IDS) {
  const merged = new Map();
  const maxLen = Math.max(0, ...order.map((id) => (perSource[id] ?? []).length));
  for (let rank = 0; rank < maxLen; rank++) {
    for (const id of order) {
      const item = (perSource[id] ?? [])[rank];
      if (!item) continue;
      const key = normalizeUrl(item.url);
      const existing = merged.get(key);
      if (existing) {
        if (!existing.sources.includes(id)) existing.sources.push(id);
        if (!existing.snippet && item.snippet) existing.snippet = item.snippet;
        copyMeta(existing, item, id);
        continue;
      }
      const entry = {
        rank: merged.size + 1,
        title: item.title,
        url: item.url,
        snippet: item.snippet ?? "",
        sources: [id],
      };
      copyMeta(entry, item, id);
      merged.set(key, entry);
    }
  }
  const out = [...merged.values()];
  for (const e of out) e.sources.sort((a, b) => SOURCE_IDS.indexOf(a) - SOURCE_IDS.indexOf(b));
  return out;
}

function copyMeta(entry, item, id) {
  if (id === "hn") {
    entry.hn = { url: item.hnUrl, points: item.points, comments: item.comments, author: item.author };
  } else if (id === "github") {
    entry.github = { stars: item.stars, language: item.language };
  }
}

// ---------- Fetching ----------

export function buildRequestUrl(id, endpoint, query, limit) {
  const u = new URL(endpoint);
  if (id === "ddg") {
    u.searchParams.set("q", query);
  } else if (id === "wiki") {
    u.searchParams.set("action", "query");
    u.searchParams.set("list", "search");
    u.searchParams.set("srsearch", query);
    u.searchParams.set("srlimit", String(limit));
    u.searchParams.set("format", "json");
    u.searchParams.set("utf8", "1");
  } else if (id === "hn") {
    u.searchParams.set("query", query);
    u.searchParams.set("hitsPerPage", String(limit));
  } else if (id === "github") {
    u.searchParams.set("q", query);
    u.searchParams.set("per_page", String(limit));
  }
  return u.toString();
}

export async function fetchSource(id, query, opts = {}) {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const timeout = opts.timeout ?? DEFAULT_TIMEOUT_MS;
  const endpoint = (opts.endpoints ?? resolveEndpoints())[id];
  const url = buildRequestUrl(id, endpoint, query, limit);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      headers: {
        "user-agent": USER_AGENT,
        accept: id === "ddg" ? "text/html" : "application/json",
        ...(id === "github" ? { "x-github-api-version": "2022-11-28" } : {}),
      },
      redirect: "follow",
      signal: AbortSignal.timeout(timeout),
    });
    const body = await res.text();
    if (!res.ok) {
      return { source: id, ok: false, status: res.status, count: 0, ms: Date.now() - started, error: "HTTP " + res.status, results: [] };
    }
    let results;
    if (id === "ddg") {
      results = parseDdgHtml(body);
      if (results.length === 0 && (res.status === 202 || /anomaly-modal|bots use DuckDuckGo|confirm this search was made by a human/i.test(body))) {
        return { source: id, ok: false, status: res.status, count: 0, ms: Date.now() - started, error: "bot challenge page (HTTP " + res.status + ")", results: [] };
      }
    } else {
      const data = JSON.parse(body);
      results = id === "wiki" ? parseWikiJson(data) : id === "hn" ? parseHnJson(data) : parseGithubJson(data);
    }
    results = results.slice(0, limit);
    return { source: id, ok: true, status: res.status, count: results.length, ms: Date.now() - started, results };
  } catch (err) {
    const timedOut = err && (err.name === "TimeoutError" || err.name === "AbortError");
    const msg = timedOut ? "timeout after " + timeout + " ms" : String((err && err.cause && err.cause.code) || (err && err.message) || err);
    return { source: id, ok: false, status: null, count: 0, ms: Date.now() - started, error: msg, results: [] };
  }
}

export async function search(query, opts = {}) {
  const sources = opts.sources ?? [...SOURCE_IDS];
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const timeout = opts.timeout ?? DEFAULT_TIMEOUT_MS;
  const endpoints = opts.endpoints ?? resolveEndpoints();
  const settled = await Promise.allSettled(sources.map((id) => fetchSource(id, query, { limit, timeout, endpoints })));
  const perSource = {};
  const sourceStatus = {};
  settled.forEach((s, i) => {
    const id = sources[i];
    const r =
      s.status === "fulfilled"
        ? s.value
        : { source: id, ok: false, status: null, count: 0, ms: 0, error: String(s.reason), results: [] };
    perSource[id] = r.results;
    sourceStatus[id] = { ok: r.ok, status: r.status, count: r.count, ms: r.ms };
    if (!r.ok) sourceStatus[id].error = r.error;
  });
  const results = mergeResults(perSource, sources).map(sanitizeDashes);
  const healthy = sources.filter((id) => sourceStatus[id].ok);
  return {
    ok: healthy.length > 0 && results.length > 0,
    query,
    sources,
    limit,
    count: results.length,
    healthySources: healthy.length,
    failedSources: sources.length - healthy.length,
    results,
    sourceStatus,
  };
}

function sanitizeDashes(value) {
  if (typeof value === "string") return value.replace(/[\u2013\u2014]/g, "-");
  if (Array.isArray(value)) return value.map(sanitizeDashes);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitizeDashes(v);
    return out;
  }
  return value;
}

// ---------- Rendering ----------

function mdEscape(s) {
  return String(s ?? "").replace(/([\[\]])/g, "\\$1");
}

export function renderMarkdown(report) {
  const lines = [];
  lines.push('# Search results for "' + report.query.replace(/"/g, "'") + '"');
  lines.push("");
  lines.push(
    report.count +
      " unique result" +
      (report.count === 1 ? "" : "s") +
      " from " +
      report.healthySources +
      " of " +
      report.sources.length +
      " source" +
      (report.sources.length === 1 ? "" : "s") +
      ".",
  );
  lines.push("");
  for (const r of report.results) {
    const meta = [];
    meta.push(r.sources.map((s) => SOURCE_LABELS[s]).join(", "));
    if (r.hn) meta.push(r.hn.points + " points, " + r.hn.comments + " comments");
    if (r.github) meta.push(r.github.stars + " stars" + (r.github.language ? ", " + r.github.language : ""));
    lines.push(r.rank + ". [" + mdEscape(r.title) + "](" + r.url + ") (" + meta.join("; ") + ")");
    if (r.snippet) lines.push("   " + r.snippet.replace(/\s+/g, " "));
  }
  if (report.results.length) lines.push("");
  lines.push("## Source status");
  lines.push("");
  for (const id of report.sources) {
    const s = report.sourceStatus[id];
    lines.push(
      "- " + SOURCE_LABELS[id] + " (" + id + "): " + (s.ok ? "ok, " + s.count + " result" + (s.count === 1 ? "" : "s") : "failed, " + s.error) + ", " + s.ms + " ms",
    );
  }
  return lines.join("\n").replace(/[\u2013\u2014]/g, "-") + "\n";
}
