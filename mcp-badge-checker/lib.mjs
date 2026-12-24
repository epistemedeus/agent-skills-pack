// mcp-badge-checker library: parse READMEs, fetch badges, probe MCP endpoints. Node 22 built-ins only.
import { readFile } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";

export const VERSION = "1.0.0";
export const DEFAULT_MAX_AGE_HOURS = 168;
export const DEFAULT_TIMEOUT_MS = 10000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const USER_AGENT = "mcp-badge-checker/" + VERSION;

export const RULES = {
  "BADGE-HTTP": "Badge URL did not return HTTP 200 or was unreachable",
  "BADGE-FAIL": "Badge reports a failing status",
  "BADGE-STALE": "Badge check timestamp is older than the maximum age",
  "BADGE-SVG-INVALID": "Badge response is not a valid SVG or JSON badge",
  "ENDPOINT-DOWN": "Referenced MCP endpoint is down or failing",
  "ENDPOINT-INSECURE": "Referenced MCP endpoint uses HTTP on a non-local host",
};

export class UsageError extends Error {}

const FAIL_WORDS = /\b(failing|failed|fail|blocked|error|errored|unreachable|down|offline)\b/i;
const ZERO_SCORE = /(^|[^\d.])0\s*\/\s*100\b/;
const BADGE_HOSTS = /(^|\.)(shields\.io|badgen\.net|badge\.fury\.io|forthebadge\.com)$/i;
const MCP_PATH = /(^|\/)(mcp|sse|messages)(\/|$)/i;
const ISO_DATE = /\b(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?)\b/g;

export function isLocalHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h.endsWith(".localhost") || h === "0.0.0.0";
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function decodeEntities(s) {
  return String(s)
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function attr(tag, name) {
  const re = new RegExp("\\b" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", "i");
  const m = re.exec(tag);
  if (!m) return null;
  return decodeEntities(m[1] ?? m[2] ?? m[3] ?? "");
}

function cleanUrl(u) {
  return decodeEntities(String(u || "").trim().replace(/^<|>$/g, ""));
}

export function parseMarkdown(text) {
  const badges = [];
  const links = [];
  const covered = [];
  const push = (b) => {
    if (b.image) badges.push(b);
  };

  const linkedImg = /\[!\[([^\]]*)\]\(\s*<?([^\s)>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)\]\(\s*<?([^\s)>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
  for (const m of text.matchAll(linkedImg)) {
    covered.push([m.index, m.index + m[0].length]);
    push({ line: lineOf(text, m.index), alt: m[1].trim(), image: cleanUrl(m[2]), link: cleanUrl(m[3]) });
  }
  const img = /!\[([^\]]*)\]\(\s*<?([^\s)>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
  for (const m of text.matchAll(img)) {
    if (covered.some(([a, b]) => m.index >= a && m.index < b)) continue;
    push({ line: lineOf(text, m.index), alt: m[1].trim(), image: cleanUrl(m[2]), link: null });
  }
  const htmlA = /<a\b[^>]*>[\s\S]*?<\/a>/gi;
  const anchors = [...text.matchAll(htmlA)].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
    href: attr(m[0].slice(0, m[0].indexOf(">") + 1), "href"),
  }));
  for (const m of text.matchAll(/<img\b[^>]*>/gi)) {
    const a = anchors.find((x) => m.index >= x.start && m.index < x.end);
    push({ line: lineOf(text, m.index), alt: (attr(m[0], "alt") || "").trim(), image: cleanUrl(attr(m[0], "src")), link: a && a.href ? cleanUrl(a.href) : null });
  }
  const refs = new Map();
  for (const m of text.matchAll(/^\s{0,3}\[([^\]]+)\]:\s*<?([^\s>]+)>?/gm)) refs.set(m[1].toLowerCase(), cleanUrl(m[2]));
  for (const m of text.matchAll(/!\[([^\]]*)\]\[([^\]]*)\]/g)) {
    const id = (m[2] || m[1]).toLowerCase();
    if (refs.has(id)) push({ line: lineOf(text, m.index), alt: m[1].trim(), image: refs.get(id), link: null });
  }

  for (const m of text.matchAll(/(^|[^!])\[([^\]\n]*)\]\(\s*<?(https?:\/\/[^\s)>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g)) {
    links.push({ line: lineOf(text, m.index), text: m[2], url: cleanUrl(m[3]) });
  }
  for (const a of anchors) {
    if (a.href && /^https?:\/\//i.test(a.href)) links.push({ line: lineOf(text, a.start), text: "", url: cleanUrl(a.href) });
  }
  for (const m of text.matchAll(/https?:\/\/[^\s)\]"'<>\x60]+/g)) {
    links.push({ line: lineOf(text, m.index), text: "", url: cleanUrl(m[0].replace(/[.,;:]+$/, "")) });
  }

  badges.sort((x, y) => x.line - y.line);
  return { badges: badges.filter(isStatusBadge), allImages: badges, links };
}

export function isStatusBadge(b) {
  const hay = (b.alt || "") + " " + (b.image || "") + " " + (b.link || "");
  let host = "";
  let query = "";
  try {
    const u = new URL(b.image, "http://placeholder.invalid/");
    host = u.hostname;
    query = u.search;
  } catch {}
  if (BADGE_HOSTS.test(host)) return true;
  if (/storegate|store-gate/i.test(hay)) return true;
  if (/\/badges?\b|\.svg(\?|$)/i.test(b.image || "")) return true;
  if (/\b(badge|status)\b/i.test(b.alt || "")) return true;
  if (/[?&](target|url)=/i.test(query)) return true;
  return false;
}

export function isMcpEndpointUrl(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return false;
    if (BADGE_HOSTS.test(u.hostname)) return false;
    if (/\/badges?\b|\.svg$/i.test(u.pathname)) return false;
    if (/storegate/i.test(u.hostname) && /badge/i.test(u.pathname)) return false;
    return MCP_PATH.test(u.pathname) || /^mcp\./i.test(u.hostname);
  } catch {
    return false;
  }
}

export function badgeTarget(imageUrl) {
  try {
    const u = new URL(imageUrl);
    const t = u.searchParams.get("target") || u.searchParams.get("url");
    return t && /^https?:\/\//i.test(t) ? t : null;
  } catch {
    return null;
  }
}

function resolveRef(ref, base) {
  if (/^(https?|data|file):/i.test(ref)) return ref;
  if (base) {
    try {
      const u = new URL(ref, base);
      return u.protocol === "file:" ? decodeURIComponent(u.pathname) : u.href;
    } catch {}
  }
  return ref;
}

async function httpRequest(url, { timeoutMs, method = "GET", headers = {}, body } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method, headers: { "user-agent": USER_AGENT, ...headers }, body, redirect: "follow", signal: ctrl.signal });
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, body: buf.subarray(0, MAX_BODY_BYTES).toString("utf8"), finalUrl: res.url || url };
  } catch (err) {
    const cause = err?.cause?.code || err?.cause?.message || err?.message || String(err);
    return { error: err?.name === "AbortError" ? "timeout after " + timeoutMs + " ms" : String(cause) };
  } finally {
    clearTimeout(timer);
  }
}

async function loadResource(ref, { timeoutMs }) {
  if (/^https?:\/\//i.test(ref)) return httpRequest(ref, { timeoutMs, headers: { accept: "image/svg+xml, application/json, */*" } });
  const path = /^file:\/\//i.test(ref) ? new URL(ref) : ref;
  try {
    return { status: 200, headers: new Headers(), body: await readFile(path, "utf8"), local: true };
  } catch (err) {
    return { error: err.code || err.message };
  }
}

function svgTexts(svg) {
  const out = [];
  for (const m of svg.matchAll(/<(title|text|desc|tspan)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const t = decodeEntities(m[2].replace(/<[^>]+>/g, "")).trim();
    if (t) out.push(t);
  }
  for (const m of svg.matchAll(/\baria-label\s*=\s*"([^"]*)"/gi)) out.push(decodeEntities(m[1]));
  return out;
}

const JSON_STATUS_KEYS = /^(label|message|status|state|value|result|verdict|score|text)$/i;

function jsonStrings(value, out = [], depth = 0) {
  if (depth > 6 || value == null) return out;
  if (Array.isArray(value)) {
    for (const v of value) jsonStrings(v, out, depth + 1);
  } else if (typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (JSON_STATUS_KEYS.test(k)) {
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out.push(String(v));
        else jsonStrings(v, out, depth + 1);
      }
    }
  }
  return out;
}

function findJsonDate(obj, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 4) return null;
  for (const [k, v] of Object.entries(obj)) {
    if (/^(checkedAt|checked_at|checked|updatedAt|updated_at|generatedAt|generated_at|timestamp|lastChecked|last_checked)$/i.test(k)) {
      const d = parseDate(v);
      if (d) return { date: d, source: "json." + k };
    }
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === "object") {
      const r = findJsonDate(v, depth + 1);
      if (r) return r;
    }
  }
  return null;
}

export function parseDate(v) {
  if (v == null) return null;
  if (typeof v === "number") {
    const d = new Date(v < 1e12 ? v * 1000 : v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const s = String(v).trim();
  if (!s) return null;
  if (/^\d{9,13}$/.test(s)) return parseDate(Number(s));
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? s + "T00:00:00Z" : s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function failingText(parts) {
  for (const p of parts) {
    const m = FAIL_WORDS.exec(p);
    if (m) return m[0];
    if (ZERO_SCORE.test(p)) return "0/100";
  }
  return null;
}

export async function checkBadge(badge, { maxAgeHours, timeoutMs, now = Date.now() }) {
  const findings = [];
  const info = { line: badge.line, alt: badge.alt, image: badge.image, link: badge.link, kind: null, status: null, httpStatus: null, checkedAt: null, checkedAtSource: null, ageHours: null, target: null };
  const add = (rule, message, fix, extra = {}) => findings.push({ rule, severity: "error", line: badge.line, url: badge.image, message, fix, ...extra });

  if (/^data:/i.test(badge.image)) {
    info.skipped = "inline data URI";
    return { info, findings, target: null };
  }
  const res = await loadResource(badge.image, { timeoutMs });
  if (res.error) {
    add("BADGE-HTTP", "Badge could not be fetched: " + res.error, "Fix or remove the badge URL on line " + badge.line + ".");
    return { info, findings, target: badgeTarget(badge.image) };
  }
  info.httpStatus = res.status;
  if (res.status !== 200) {
    add("BADGE-HTTP", "Badge returned HTTP " + res.status, "Point the badge at a live StoreGate badge URL.", { httpStatus: res.status });
    return { info, findings, target: badgeTarget(badge.image) };
  }

  const body = res.body.replace(/^\uFEFF/, "").trim();
  const ctype = (res.headers.get("content-type") || "").toLowerCase();
  let kind = null;
  let texts = [];
  let dateHit = null;
  if (body.startsWith("{")) {
    try {
      const json = JSON.parse(body);
      kind = "json";
      texts = jsonStrings(json);
      dateHit = findJsonDate(json);
      const t = json && typeof json === "object" ? json.target || json.url || json.endpoint : null;
      if (typeof t === "string" && /^https?:\/\//i.test(t)) info.jsonTarget = t;
    } catch {
      add("BADGE-SVG-INVALID", "Badge returned JSON that does not parse", "Serve a valid SVG or JSON badge.");
    }
  } else if (/<svg[\s>]/i.test(body)) {
    kind = "svg";
    if (!/<\/svg\s*>/i.test(body)) add("BADGE-SVG-INVALID", "Badge SVG is truncated (missing closing </svg>)", "Serve a complete SVG badge.");
    texts = svgTexts(body);
  } else {
    add("BADGE-SVG-INVALID", "Badge response (" + (ctype || "unknown content type") + ") is neither SVG nor JSON", "Serve the badge as image/svg+xml or application/json.");
  }
  info.kind = kind;
  info.status = texts.length ? texts.join(" | ") : null;

  const fail = failingText(texts.concat([badge.alt || ""]));
  if (fail && kind) {
    add("BADGE-FAIL", "Badge reports a failing status: \"" + (info.status || badge.alt) + "\" (matched \"" + fail + "\")", "Fix the MCP server until the StoreGate check passes, then refresh the badge.");
  }

  const headerChecked = res.headers.get("x-storegate-checked-at");
  if (headerChecked && parseDate(headerChecked)) dateHit = { date: parseDate(headerChecked), source: "header.x-storegate-checked-at" };
  if (!dateHit && kind === "svg") {
    outer: for (const t of texts) {
      for (const m of t.matchAll(ISO_DATE)) {
        const d = parseDate(m[1]);
        if (d) {
          dateHit = { date: d, source: "svg.text" };
          break outer;
        }
      }
    }
  }
  if (!dateHit) {
    const lm = res.headers.get("last-modified");
    if (lm && parseDate(lm)) dateHit = { date: parseDate(lm), source: "header.last-modified" };
  }
  if (dateHit) {
    const ageHours = (now - dateHit.date.getTime()) / 3600000;
    info.checkedAt = dateHit.date.toISOString();
    info.checkedAtSource = dateHit.source;
    info.ageHours = Math.round(ageHours * 100) / 100;
    if (ageHours > maxAgeHours) {
      add("BADGE-STALE", "Badge was last checked " + info.ageHours + " hours ago (" + info.checkedAtSource + "), older than the " + maxAgeHours + " hour limit", "Re-run the StoreGate check so the badge carries a fresh timestamp.", { checkedAt: info.checkedAt, ageHours: info.ageHours });
    }
  }

  const target = badgeTarget(badge.image) || info.jsonTarget || null;
  info.target = target;
  return { info, findings, target };
}

function hasPrm(headers, body) {
  const wa = headers.get("www-authenticate") || "";
  if (/resource_metadata\s*=/i.test(wa)) return true;
  return /"resource_metadata"\s*:/i.test(body || "");
}

export async function probeEndpoint(url, { timeoutMs }) {
  const result = { url, healthy: false, method: null, httpStatus: null, detail: "" };
  const init = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcp-badge-checker", version: VERSION } },
  });
  let res = await httpRequest(url, { timeoutMs, method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: init });
  result.method = "POST initialize";
  if (!res.error && [400, 404, 405, 406, 415].includes(res.status)) {
    const get = await httpRequest(url, { timeoutMs, headers: { accept: "application/json, text/event-stream, */*" } });
    if (!get.error && (get.status < 400 || get.status === 401)) {
      res = get;
      result.method = "GET";
    }
  }
  if (res.error) {
    result.detail = "unreachable: " + res.error;
    return result;
  }
  result.httpStatus = res.status;
  if (res.status >= 200 && res.status < 300) {
    result.healthy = true;
    result.detail = "HTTP " + res.status;
  } else if (res.status === 401 && hasPrm(res.headers, res.body)) {
    result.healthy = true;
    result.detail = "HTTP 401 with Protected Resource Metadata challenge";
  } else if (res.status === 401) {
    result.detail = "HTTP 401 without a resource_metadata challenge";
  } else {
    result.detail = "HTTP " + res.status;
  }
  return result;
}

export async function runCheck({ input, maxAgeHours = DEFAULT_MAX_AGE_HOURS, timeoutMs = DEFAULT_TIMEOUT_MS, probeEndpoints = false, now = Date.now() } = {}) {
  if (!input) throw new UsageError("Missing <readme-path-or-url>");
  let text;
  let base = null;
  if (/^https?:\/\//i.test(input)) {
    const res = await httpRequest(input, { timeoutMs, headers: { accept: "text/markdown, text/plain, text/html, */*" } });
    if (res.error) throw new UsageError("Could not fetch README " + input + ": " + res.error);
    if (res.status !== 200) throw new UsageError("README " + input + " returned HTTP " + res.status);
    text = res.body;
    base = res.finalUrl || input;
  } else {
    try {
      text = await readFile(input, "utf8");
    } catch (err) {
      throw new UsageError("Could not read README " + input + ": " + (err.code || err.message));
    }
    base = pathToFileURL(resolvePath(input)).href;
  }

  const parsed = parseMarkdown(text);
  const badges = parsed.badges.map((b) => ({ ...b, image: resolveRef(b.image, base), link: b.link ? resolveRef(b.link, base) : null }));

  const findings = [];
  const badgeReports = [];
  const endpointMap = new Map();
  const addEndpoint = (url, line, reason) => {
    if (!endpointMap.has(url)) endpointMap.set(url, { url, line, reasons: [reason] });
    else if (!endpointMap.get(url).reasons.includes(reason)) endpointMap.get(url).reasons.push(reason);
  };

  for (const b of badges) {
    const r = await checkBadge(b, { maxAgeHours, timeoutMs, now });
    badgeReports.push(r.info);
    findings.push(...r.findings);
    if (r.target) addEndpoint(r.target, b.line, "badge-target");
    if (probeEndpoints && b.link && b.link !== b.image && isMcpEndpointUrl(b.link)) addEndpoint(b.link, b.line, "badge-link");
  }

  if (probeEndpoints) {
    for (const l of parsed.links) if (isMcpEndpointUrl(l.url)) addEndpoint(l.url, l.line, "readme-link");
  }

  const endpointReports = [];
  for (const ep of endpointMap.values()) {
    const report = { url: ep.url, line: ep.line, reasons: ep.reasons, healthy: null, httpStatus: null, method: null, detail: "" };
    let u = null;
    try {
      u = new URL(ep.url);
    } catch {}
    if (u && u.protocol === "http:" && !isLocalHost(u.hostname)) {
      findings.push({ rule: "ENDPOINT-INSECURE", severity: "error", line: ep.line, url: ep.url, message: "MCP endpoint uses http:// on non-local host " + u.hostname, fix: "Serve the MCP endpoint over https://." });
    }
    const p = await probeEndpoint(ep.url, { timeoutMs });
    report.healthy = p.healthy;
    report.httpStatus = p.httpStatus;
    report.method = p.method;
    report.detail = p.detail;
    if (!p.healthy) {
      findings.push({ rule: "ENDPOINT-DOWN", severity: "error", line: ep.line, url: ep.url, message: "MCP endpoint is failing: " + p.detail + " (" + p.method + ")", fix: "Restore the endpoint so it answers initialize with 2xx, or 401 with a resource_metadata challenge." });
    }
    endpointReports.push(report);
  }

  findings.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
  const ok = findings.length === 0;
  return {
    tool: "mcp-badge-checker",
    version: VERSION,
    source: input,
    ok,
    exitCode: ok ? 0 : 1,
    maxAgeHours,
    probeEndpoints,
    checkedAt: new Date(now).toISOString(),
    summary: { badges: badgeReports.length, endpoints: endpointReports.length, findings: findings.length },
    badges: badgeReports,
    endpoints: endpointReports,
    findings,
  };
}

export function formatText(report) {
  const lines = [];
  lines.push("mcp-badge-checker " + report.version + ": " + (report.ok ? "HEALTHY" : "ISSUES FOUND"));
  lines.push("Source: " + report.source);
  lines.push("Badges: " + report.summary.badges + "  Endpoints probed: " + report.summary.endpoints + "  Findings: " + report.summary.findings + "  Max age: " + report.maxAgeHours + "h");
  for (const b of report.badges) {
    const bits = ["line " + b.line, b.image];
    if (b.httpStatus != null) bits.push("HTTP " + b.httpStatus);
    if (b.status) bits.push("\"" + b.status + "\"");
    if (b.ageHours != null) bits.push("age " + b.ageHours + "h");
    if (b.skipped) bits.push("skipped: " + b.skipped);
    lines.push("  badge " + bits.join("  "));
  }
  for (const e of report.endpoints) {
    lines.push("  endpoint line " + e.line + "  " + e.url + "  " + (e.healthy ? "healthy" : "failing") + "  " + e.detail);
  }
  if (report.findings.length) {
    lines.push("");
    for (const f of report.findings) {
      lines.push("[" + f.rule + "] line " + f.line + ": " + f.message);
      lines.push("    fix: " + f.fix);
    }
  }
  lines.push("");
  lines.push("Exit code: " + report.exitCode);
  return lines.join("\n");
}
