// http-security-header-grader library. Zero dependencies, Node 22 built-ins only.
import { readFile } from "node:fs/promises";

export const VERSION = "0.9.0";
export const GRADES = ["A+", "A", "B", "C", "D", "F"];
const UA = "http-security-header-grader/" + VERSION;

export class ProbeError extends Error {}

export const RECOMMENDED = Object.freeze({
  hsts: "strict-transport-security: max-age=63072000; includeSubDomains; preload",
  csp: "content-security-policy: default-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
  nosniff: "x-content-type-options: nosniff",
  framing: "x-frame-options: DENY",
  referrer: "referrer-policy: strict-origin-when-cross-origin",
  permissions: "permissions-policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  coop: "cross-origin-opener-policy: same-origin",
  corp: "cross-origin-resource-policy: same-origin",
});

export function isUrl(s) {
  return /^https?:\/\//i.test(s);
}

// Accepts a Headers object, a plain object, an array of [name, value] pairs, or raw header text.
export function normalizeHeaders(input) {
  const out = {};
  if (!input) return out;
  let entries;
  if (typeof input.get === "function" && typeof input.entries === "function") entries = [...input.entries()];
  else if (Array.isArray(input)) entries = input;
  else if (typeof input === "object") entries = Object.entries(input);
  else if (typeof input === "string") {
    entries = input.split(/\r?\n/).filter((l) => l.includes(":") && !/^HTTP\//i.test(l)).map((l) => {
      const i = l.indexOf(":");
      return [l.slice(0, i), l.slice(i + 1)];
    });
  } else return out;
  for (const e of entries) {
    if (!Array.isArray(e) || typeof e[0] !== "string") continue;
    const key = e[0].toLowerCase().trim();
    const val = Array.isArray(e[1]) ? e[1].join(", ") : String(e[1] ?? "").trim();
    out[key] = key in out ? out[key] + ", " + val : val;
  }
  return out;
}

function parseCsp(value) {
  const d = {};
  for (const part of String(value).split(";")) {
    const t = part.trim().split(/\s+/).filter(Boolean);
    if (t.length) d[t[0].toLowerCase()] = t.slice(1).map((x) => x.toLowerCase());
  }
  return d;
}

function item(id, header, status, points, max, detail, fix) {
  return { id, header, status, points, max_points: max, detail, fix: status === "pass" ? null : fix };
}

export function gradeForScore(score) {
  if (score >= 95) return "A+";
  if (score >= 90) return "A";
  if (score >= 75) return "B";
  if (score >= 60) return "C";
  if (score >= 40) return "D";
  return "F";
}

export function gradeRank(g) {
  const i = GRADES.indexOf(String(g).toUpperCase());
  return i < 0 ? -1 : GRADES.length - i;
}

function checkHsts(h, https) {
  const v = h["strict-transport-security"];
  const max = 20;
  if (!https) return { ...item("hsts", "strict-transport-security", "pass", max, max, "Target is plain HTTP, so HSTS does not apply to this response.", null), fix: null, skipped: true };
  if (!v) return item("hsts", "strict-transport-security", "fail", 0, max, "Strict-Transport-Security is missing.", RECOMMENDED.hsts);
  const m = /max-age\s*=\s*"?(\d+)"?/i.exec(v);
  const age = m ? Number(m[1]) : 0;
  const sub = /includesubdomains/i.test(v);
  if (age === 0) return item("hsts", "strict-transport-security", "fail", 0, max, "HSTS max-age is missing or 0, which disables HSTS.", RECOMMENDED.hsts);
  if (age < 31536000) return item("hsts", "strict-transport-security", "warn", sub ? 8 : 6, max, "HSTS max-age=" + age + " is below 31536000 (one year).", RECOMMENDED.hsts);
  if (!sub) return item("hsts", "strict-transport-security", "warn", 15, max, "HSTS max-age is strong but includeSubDomains is missing.", RECOMMENDED.hsts);
  return item("hsts", "strict-transport-security", "pass", max, max, "HSTS max-age=" + age + " with includeSubDomains." + (/preload/i.test(v) ? " preload present." : ""), null);
}

function checkCsp(h) {
  const v = h["content-security-policy"];
  const max = 20;
  if (!v) {
    const ro = h["content-security-policy-report-only"];
    return item("csp", "content-security-policy", "fail", ro ? 3 : 0, max, ro ? "Only Content-Security-Policy-Report-Only is set; it reports but does not enforce." : "Content-Security-Policy is missing.", RECOMMENDED.csp);
  }
  const d = parseCsp(v);
  const flags = [];
  let pts = 12;
  const scriptSrc = d["script-src"] || d["default-src"] || [];
  const nonceOrHash = scriptSrc.some((s) => /^'(nonce-|sha(256|384|512)-)/.test(s)) || scriptSrc.includes("'strict-dynamic'");
  if (scriptSrc.includes("'unsafe-inline'") && !nonceOrHash) { flags.push("unsafe-inline"); pts -= 4; }
  if (scriptSrc.includes("'unsafe-eval'") || (d["default-src"] || []).includes("'unsafe-eval'")) { flags.push("unsafe-eval"); pts -= 4; }
  if (scriptSrc.includes("*") || scriptSrc.includes("https:")) { flags.push("wildcard script source"); pts -= 2; }
  let bonus = 0;
  if (d["object-src"]?.includes("'none'") || (d["default-src"] || []).includes("'none'")) bonus += 3;
  if (d["base-uri"]) bonus += 2;
  if (d["frame-ancestors"]) bonus += 3;
  pts = Math.max(0, Math.min(max, pts + bonus));
  const status = flags.length === 0 && bonus >= 5 ? "pass" : flags.length >= 2 ? "fail" : "warn";
  const detail = "CSP present" + (flags.length ? "; flagged: " + flags.join(", ") : "; no unsafe-inline or unsafe-eval in script sources") + (bonus ? "; hardening directives found." : "; add object-src 'none', base-uri, and frame-ancestors.");
  return { ...item("csp", "content-security-policy", status === "pass" ? "pass" : status, pts, max, detail, RECOMMENDED.csp), flags };
}

function checkNosniff(h) {
  const v = h["x-content-type-options"];
  const max = 10;
  if (v && v.toLowerCase().split(",").map((s) => s.trim()).includes("nosniff")) return item("nosniff", "x-content-type-options", "pass", max, max, "X-Content-Type-Options: nosniff.", null);
  return item("nosniff", "x-content-type-options", "fail", 0, max, v ? "X-Content-Type-Options is set to " + v + " instead of nosniff." : "X-Content-Type-Options is missing.", RECOMMENDED.nosniff);
}

function checkFraming(h) {
  const v = h["x-frame-options"];
  const max = 10;
  const csp = h["content-security-policy"] ? parseCsp(h["content-security-policy"]) : {};
  const fa = csp["frame-ancestors"];
  if (fa && fa.length && !fa.includes("*")) return item("framing", "x-frame-options", "pass", max, max, "CSP frame-ancestors " + fa.join(" ") + " controls framing.", null);
  const xfo = v ? v.trim().toUpperCase() : "";
  if (xfo === "DENY" || xfo === "SAMEORIGIN") return item("framing", "x-frame-options", "pass", max, max, "X-Frame-Options: " + xfo + ".", null);
  return item("framing", "x-frame-options", "fail", 0, max, v ? "X-Frame-Options value " + v + " gives no reliable protection." : "Neither X-Frame-Options nor CSP frame-ancestors is set.", "content-security-policy: frame-ancestors 'none'");
}

const STRICT_REFERRER = new Set(["no-referrer", "same-origin", "strict-origin", "strict-origin-when-cross-origin"]);
const WEAK_REFERRER = new Set(["origin", "origin-when-cross-origin", "no-referrer-when-downgrade"]);

function checkReferrer(h) {
  const v = h["referrer-policy"];
  const max = 8;
  if (!v) return item("referrer", "referrer-policy", "fail", 0, max, "Referrer-Policy is missing; browsers fall back to their default.", RECOMMENDED.referrer);
  const tokens = v.toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  const effective = [...tokens].reverse().find((t) => STRICT_REFERRER.has(t) || WEAK_REFERRER.has(t) || t === "unsafe-url");
  if (STRICT_REFERRER.has(effective)) return item("referrer", "referrer-policy", "pass", max, max, "Referrer-Policy: " + effective + ".", null);
  if (WEAK_REFERRER.has(effective)) return item("referrer", "referrer-policy", "warn", 4, max, "Referrer-Policy " + effective + " leaks more referrer data than needed.", RECOMMENDED.referrer);
  return item("referrer", "referrer-policy", "fail", 0, max, "Referrer-Policy " + v + " is unsafe or unrecognized.", RECOMMENDED.referrer);
}

function checkPermissions(h) {
  const v = h["permissions-policy"];
  const max = 8;
  if (v && v.trim()) return item("permissions", "permissions-policy", "pass", max, max, "Permissions-Policy is set.", null);
  return item("permissions", "permissions-policy", "fail", 0, max, "Permissions-Policy is missing.", RECOMMENDED.permissions);
}

function checkCoop(h) {
  const v = (h["cross-origin-opener-policy"] || "").toLowerCase().split(";")[0].trim();
  const max = 7;
  if (v === "same-origin") return item("coop", "cross-origin-opener-policy", "pass", max, max, "Cross-Origin-Opener-Policy: same-origin.", null);
  if (v === "same-origin-allow-popups") return item("coop", "cross-origin-opener-policy", "warn", 5, max, "Cross-Origin-Opener-Policy: same-origin-allow-popups keeps popup access.", RECOMMENDED.coop);
  return item("coop", "cross-origin-opener-policy", "fail", 0, max, v ? "Cross-Origin-Opener-Policy: " + v + " does not isolate the browsing context." : "Cross-Origin-Opener-Policy is missing.", RECOMMENDED.coop);
}

function checkCorp(h) {
  const v = (h["cross-origin-resource-policy"] || "").toLowerCase().trim();
  const max = 7;
  if (v === "same-origin" || v === "same-site") return item("corp", "cross-origin-resource-policy", "pass", max, max, "Cross-Origin-Resource-Policy: " + v + ".", null);
  if (v === "cross-origin") return item("corp", "cross-origin-resource-policy", "warn", 4, max, "Cross-Origin-Resource-Policy: cross-origin allows embedding by any site.", RECOMMENDED.corp);
  return item("corp", "cross-origin-resource-policy", "fail", 0, max, v ? "Cross-Origin-Resource-Policy value " + v + " is unrecognized." : "Cross-Origin-Resource-Policy is missing.", RECOMMENDED.corp);
}

function checkLeaks(h) {
  const max = 10;
  const found = [];
  let pts = max;
  const server = h["server"];
  const powered = h["x-powered-by"];
  if (powered) { found.push("x-powered-by: " + powered); pts -= 5; }
  if (server) {
    found.push("server: " + server);
    pts -= /\d/.test(server) ? 5 : 3;
  }
  for (const k of ["x-aspnet-version", "x-aspnetmvc-version", "x-generator"]) if (h[k]) { found.push(k + ": " + h[k]); pts -= 2; }
  pts = Math.max(0, pts);
  const fixes = [];
  if (powered) fixes.push("remove header x-powered-by");
  if (server) fixes.push("remove or genericize header server");
  return item("info_leak", "server, x-powered-by", pts === max ? "pass" : pts >= 5 ? "warn" : "fail", pts, max, found.length ? "Information leak headers present: " + found.join("; ") + "." : "No server, X-Powered-By, or version headers exposed.", fixes.join("; ") || null);
}

export function gradeHeaders(headers, opts = {}) {
  const h = normalizeHeaders(headers);
  const https = opts.https !== false;
  const checks = [checkHsts(h, https), checkCsp(h), checkNosniff(h), checkFraming(h), checkReferrer(h), checkPermissions(h), checkCoop(h), checkCorp(h), checkLeaks(h)];
  const earned = checks.reduce((s, c) => s + c.points, 0);
  const possible = checks.reduce((s, c) => s + c.max_points, 0);
  const score = Math.round((earned / possible) * 100);
  const grade = gradeForScore(score);
  return {
    score,
    grade,
    points: { earned, possible },
    checks,
    remediations: checks.filter((c) => c.fix).map((c) => ({ id: c.id, header: c.header, status: c.status, fix: c.fix })),
    headers_seen: h,
  };
}

export async function probeUrl(url, { method = "GET", timeoutMs = 10000, maxRedirects = 5 } = {}) {
  const chain = [];
  let current = url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    let res;
    try {
      res = await fetch(current, { method, redirect: "manual", headers: { "user-agent": UA, "x-pilot-qa": "1", accept: "*/*" }, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const cause = e.name === "TimeoutError" ? "timeout after " + timeoutMs + " ms" : e.cause?.code || e.cause?.message || e.message;
      throw new ProbeError("fetch failed for " + current + ": " + cause);
    }
    try { await res.body?.cancel(); } catch {}
    chain.push({ url: current, status: res.status });
    const loc = res.headers.get("location");
    if ([301, 302, 303, 307, 308].includes(res.status) && loc && hop < maxRedirects) {
      current = new URL(loc, current).href;
      continue;
    }
    return { final_url: current, status: res.status, headers: normalizeHeaders(res.headers), redirects: chain.slice(0, -1), https: new URL(current).protocol === "https:" };
  }
  throw new ProbeError("too many redirects for " + url);
}

// Offline input: a headers object, { headers: {...} }, { url, status, headers }, an array of pairs, or raw header text.
export async function loadHeaderFile(file) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    throw new ProbeError("cannot read " + file + ": " + e.code);
  }
  text = text.replace(/^\uFEFF/, "");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    if (!/^\s*HTTP\//i.test(text) && !/^\s*[A-Za-z0-9-]+\s*:/m.test(text)) throw new ProbeError("file " + file + " is neither JSON headers nor raw HTTP header text");
    const statusLine = /^\s*HTTP\/\S+\s+(\d{3})/i.exec(text);
    return { headers: normalizeHeaders(text), status: statusLine ? Number(statusLine[1]) : null, url: null, https: null };
  }
  if (Array.isArray(parsed)) return { headers: normalizeHeaders(parsed), status: null, url: null, https: null };
  if (!parsed || typeof parsed !== "object") throw new ProbeError("file " + file + " must contain a headers object");
  const src = parsed.headers && typeof parsed.headers === "object" ? parsed.headers : parsed;
  const url = typeof parsed.url === "string" ? parsed.url : null;
  return { headers: normalizeHeaders(src), status: typeof parsed.status === "number" ? parsed.status : null, url, https: url ? /^https:/i.test(url) : null };
}
