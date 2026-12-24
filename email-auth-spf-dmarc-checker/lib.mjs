// email-auth-spf-dmarc-checker library. Zero dependencies, Node 22 built-ins only.
// Read-only DNS audit of SPF, DMARC, DKIM selectors, BIMI, and MTA-STS with a 0 to 100
// deliverability score, a PASS, WARN, or FAIL verdict, and exact DNS TXT remediation lines.
import dnsPromises from "node:dns/promises";
import { createPublicKey } from "node:crypto";
import net from "node:net";
import { domainToASCII } from "node:url";
import { readFile } from "node:fs/promises";

export const VERSION = "0.9.0";
export const QA_HEADER = { "x-pilot-qa": "1" };
export const DOH_ENDPOINTS = ["https://cloudflare-dns.com/dns-query", "https://dns.google/resolve"];
export const SPF_LOOKUP_LIMIT = 10;
export const SPF_MAX_DEPTH = 10;

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

// ---------------------------------------------------------------------------
// Domain normalization
// ---------------------------------------------------------------------------

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function normalizeDomain(input) {
  if (typeof input !== "string" || !input.trim()) throw new UsageError("missing <domain>");
  let s = input.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    let u;
    try { u = new URL(s); } catch { throw new UsageError("invalid URL: " + input); }
    s = u.hostname;
  } else {
    s = s.replace(/^mailto:/i, "").split(/[/?#]/)[0];
    if (s.includes("@")) s = s.slice(s.lastIndexOf("@") + 1);
    s = s.replace(/:\d+$/, "");
  }
  s = s.replace(/\.+$/, "");
  if (!s) throw new UsageError("invalid domain: empty hostname");
  if (s.startsWith("[") || net.isIP(s)) throw new UsageError("pass a domain name, not an IP address: " + s);
  const ascii = domainToASCII(s).toLowerCase();
  if (!ascii || net.isIP(ascii)) throw new UsageError("invalid domain: " + input);
  if (ascii.length > 253) throw new UsageError("invalid domain: longer than 253 characters");
  const labels = ascii.split(".");
  if (labels.length < 2) throw new UsageError("invalid domain: " + ascii + " (a domain needs at least two labels)");
  for (const l of labels) if (!LABEL.test(l)) throw new UsageError("invalid domain: " + ascii + " (bad label " + JSON.stringify(l) + ")");
  const tld = labels[labels.length - 1];
  if (!/[a-z]/.test(tld) && !tld.startsWith("xn--")) throw new UsageError("invalid domain: " + ascii + " (numeric top level label)");
  return ascii;
}

export function parseSelectors(csv) {
  if (csv == null) return [];
  const out = [];
  for (const raw of String(csv).split(",")) {
    const s = raw.trim().toLowerCase();
    if (!s) continue;
    if (!/^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/.test(s)) throw new UsageError("invalid DKIM selector: " + raw);
    if (!out.includes(s)) out.push(s);
  }
  if (!out.length) throw new UsageError("--dkim-selector needs at least one selector");
  return out;
}

// ---------------------------------------------------------------------------
// Resolvers
// ---------------------------------------------------------------------------

const NOT_FOUND = new Set(["ENOTFOUND", "ENODATA", "NXDOMAIN", "ENOENT"]);
const DOH_TYPES = { MX: 15, TXT: 16, CNAME: 5 };

function withTimeout(promise, ms, label) {
  let t;
  const timeout = new Promise((_, rej) => {
    t = setTimeout(() => rej(Object.assign(new Error(label + " timed out after " + ms + " ms"), { code: "ETIMEOUT" })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

async function attempt(fn, ...args) {
  try {
    const records = await fn(...args);
    return { ok: true, records: Array.isArray(records) ? records : [] };
  } catch (e) {
    const code = e?.code ?? "ERROR";
    if (NOT_FOUND.has(code)) return { ok: true, records: [], empty: code };
    return { ok: false, records: [], error: code };
  }
}

function unquoteTxt(data) {
  const chunks = [];
  const re = /"((?:[^"\\]|\\.)*)"/g;
  let m;
  while ((m = re.exec(data))) chunks.push(m[1].replace(/\\(\d{3}|.)/g, (_, c) => (/^\d{3}$/.test(c) ? String.fromCharCode(Number(c)) : c)));
  return chunks.length ? chunks : [data];
}

/** Query one DNS-over-HTTPS JSON endpoint list (RFC 8484 JSON). */
export async function dohQuery(name, type, timeoutMs, endpoints = DOH_ENDPOINTS, fetchImpl = fetch) {
  let lastErr = null;
  for (const ep of endpoints) {
    try {
      const sep = ep.includes("?") ? "&" : "?";
      const res = await fetchImpl(ep + sep + "name=" + encodeURIComponent(name) + "&type=" + type, {
        headers: { accept: "application/dns-json", ...QA_HEADER },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) { lastErr = "HTTP " + res.status; continue; }
      const j = await res.json();
      if (j.Status === 3) return { ok: true, records: [], empty: "NXDOMAIN", via: ep };
      if (j.Status !== 0) { lastErr = "DNS status " + j.Status; continue; }
      const answers = (Array.isArray(j.Answer) ? j.Answer : []).filter((a) => a.type === DOH_TYPES[type]);
      let records;
      if (type === "MX") {
        records = answers.map((a) => {
          const [prio, ex] = String(a.data).trim().split(/\s+/);
          return { priority: Number(prio), exchange: ex ?? "" };
        });
      } else if (type === "TXT") records = answers.map((a) => unquoteTxt(String(a.data)));
      else records = answers.map((a) => String(a.data));
      return { ok: true, records, via: ep };
    } catch (e) {
      lastErr = e?.name === "TimeoutError" ? "DoH timeout" : String(e?.cause?.code ?? e?.message ?? e);
    }
  }
  return { ok: false, records: [], error: "DoH failed: " + lastErr };
}

/**
 * System resolver with automatic DNS-over-HTTPS fallback when the system resolver
 * errors or returns no records for the requested type. system is injectable for tests.
 */
export function liveResolver({ doh = true, dohEndpoints = DOH_ENDPOINTS, timeoutMs = 10000, system, fetchImpl = fetch } = {}) {
  const r = system ?? new dnsPromises.Resolver();
  const stats = { dohUsed: false, dohQueries: 0 };
  const wrap = (type, method) => async (name) => {
    const sys = await withTimeout(attempt((n) => r[method](n), name), timeoutMs, type + " " + name).catch((e) => ({ ok: false, records: [], error: e.code ?? "ERROR" }));
    if (sys.ok && sys.records.length > 0) return sys.records;
    if (!doh) {
      if (!sys.ok) throw Object.assign(new Error(sys.error), { code: sys.error });
      return sys.records;
    }
    stats.dohQueries++;
    const h = await dohQuery(name, type, timeoutMs, dohEndpoints, fetchImpl);
    if (h.ok) {
      if (h.records.length) stats.dohUsed = true;
      return h.records;
    }
    if (!sys.ok) throw Object.assign(new Error(sys.error), { code: sys.error });
    return sys.records;
  };
  return { TXT: wrap("TXT", "resolveTxt"), MX: wrap("MX", "resolveMx"), CNAME: wrap("CNAME", "resolveCname"), stats };
}

/**
 * Fixture resolver for offline audits. Accepts { "dns": { ... } } or a flat map.
 * Keys: "<name> TXT", "<name> MX", "<name> CNAME", or bare "<name>" (treated as TXT).
 * TXT values: ["v=spf1 -all"] or [["v=spf1 ", "-all"]]. MX values: [{ "priority": 10, "exchange": "mx.example.com" }].
 * A value of { "error": "SERVFAIL" } simulates a failed lookup.
 */
export function fixtureResolver(fixture) {
  const fx = fixture && typeof fixture === "object" && fixture.dns && typeof fixture.dns === "object" ? fixture.dns : fixture ?? {};
  const map = new Map();
  for (const [k, v] of Object.entries(fx)) {
    const m = /^(.+?)\s+(TXT|MX|CNAME)$/i.exec(k.trim());
    const key = m ? m[1].toLowerCase().replace(/\.$/, "") + " " + m[2].toUpperCase() : k.trim().toLowerCase().replace(/\.$/, "") + " TXT";
    map.set(key, v);
  }
  const make = (type) => async (name) => {
    const v = map.get(String(name).toLowerCase().replace(/\.$/, "") + " " + type);
    if (v == null) return [];
    if (typeof v === "object" && !Array.isArray(v) && v.error) throw Object.assign(new Error(String(v.error)), { code: String(v.error) });
    return Array.isArray(v) ? v : [v];
  };
  return { TXT: make("TXT"), MX: make("MX"), CNAME: make("CNAME"), stats: { dohUsed: false, dohQueries: 0 } };
}

function makeDns(resolver) {
  const errors = [];
  const call = async (type, name) => {
    try {
      const r = await resolver[type](name);
      return Array.isArray(r) ? r : [];
    } catch (e) {
      if (!NOT_FOUND.has(e?.code)) errors.push({ name, type, error: e?.code ?? String(e?.message ?? e) });
      return [];
    }
  };
  return {
    errors,
    txt: async (name) => (await call("TXT", name)).map((r) => (Array.isArray(r) ? r.join("") : String(r)).trim()),
    mx: async (name) => (await call("MX", name)).map((m) => (typeof m === "string" ? { priority: 0, exchange: m } : { priority: Number(m.priority ?? 0), exchange: String(m.exchange ?? "") }))
      .map((m) => ({ priority: m.priority, exchange: m.exchange.toLowerCase().replace(/\.$/, "") }))
      .sort((a, b) => a.priority - b.priority),
    cname: async (name) => (await call("CNAME", name)).map((c) => String(c).toLowerCase().replace(/\.$/, "")),
  };
}

// ---------------------------------------------------------------------------
// SPF (RFC 7208)
// ---------------------------------------------------------------------------

const LOOKUP_MECHS = new Set(["include", "a", "mx", "ptr", "exists"]);

export function isSpfRecord(txt) {
  return /^v=spf1(\s|$)/i.test(String(txt).trim());
}

export function parseSpfRecord(record) {
  const text = String(record ?? "").trim();
  const tokens = text.split(/\s+/).filter(Boolean);
  const terms = [];
  for (const tok of tokens.slice(1)) {
    const mod = /^(redirect|exp)=(.+)$/i.exec(tok);
    if (mod) { terms.push({ raw: tok, kind: "modifier", name: mod[1].toLowerCase(), value: mod[2] }); continue; }
    let qualifier = "+";
    let body = tok;
    if (/^[+\-~?]/.test(tok)) { qualifier = tok[0]; body = tok.slice(1); }
    const m = /^([a-z0-9]+)(?:([:=/])(.*))?$/i.exec(body);
    terms.push({ raw: tok, kind: "mechanism", name: (m ? m[1] : body).toLowerCase(), qualifier, value: m && m[3] !== undefined ? m[3] : null });
  }
  return { text, terms };
}

function countsLookup(t) {
  return (t.kind === "mechanism" && LOOKUP_MECHS.has(t.name)) || (t.kind === "modifier" && t.name === "redirect");
}

/** DNS lookups directly listed in one record (no recursion). */
export function directSpfLookups(record) {
  return parseSpfRecord(record).terms.filter(countsLookup).length;
}

function expandTarget(value, domain) {
  if (!value) return null;
  const v = value.replace(/\.$/, "").toLowerCase();
  if (v.includes("%")) return v.includes("%{d}") && !/%(?!\{d\})/.test(v) ? v.replace(/%\{d\}/gi, domain) : null;
  return v;
}

async function walkSpf(dns, domain, state, depth) {
  if (depth > SPF_MAX_DEPTH) { state.depthExceeded = true; return; }
  if (state.stack.has(domain)) { state.cycles.push(domain); return; }
  state.stack.add(domain);
  const records = (await dns.txt(domain)).filter(isSpfRecord);
  if (!records.length) { if (depth > 0) state.missingIncludes.push(domain); state.stack.delete(domain); return; }
  if (records.length > 1 && depth > 0) state.nestedMultiple.push(domain);
  for (const t of parseSpfRecord(records[0]).terms) {
    if (!countsLookup(t)) continue;
    state.count++;
    state.terms.push({ domain, term: t.raw });
    if (t.name === "include" || t.name === "redirect") {
      const target = expandTarget(t.value, domain);
      if (target) await walkSpf(dns, target, state, depth + 1);
    }
  }
  state.stack.delete(domain);
}

const QUALIFIER_POLICY = { "-": "fail", "~": "softfail", "?": "neutral", "+": "pass" };

function stripAll(record) {
  return record.trim().split(/\s+/).filter((t, i) => i === 0 || !/^[+\-~?]?all$/i.test(t)).join(" ");
}

export function mergeSpfRecords(records) {
  const seen = new Set();
  const terms = [];
  const quals = [];
  for (const r of records) {
    for (const t of parseSpfRecord(r).terms) {
      if (t.kind === "mechanism" && t.name === "all") { quals.push(t.qualifier); continue; }
      const key = t.raw.toLowerCase();
      if (!seen.has(key)) { seen.add(key); terms.push(t.raw); }
    }
  }
  const q = quals.length && quals.every((x) => x === "~" || x === "?") ? "~" : "-";
  return ["v=spf1", ...terms, q + "all"].join(" ");
}

async function auditSpf(dns, domain, add, fix) {
  const records = (await dns.txt(domain)).filter(isSpfRecord);
  const out = { found: records.length > 0, count: records.length, records, record: records[0] ?? null, mechanisms: [], allQualifier: null, policy: null, redirect: null, directLookups: 0, recursiveLookups: 0, lookupLimit: SPF_LOOKUP_LIMIT, lookupTerms: [], ptr: false, cycles: [], missingIncludes: [], permerror: false };
  if (!records.length) {
    add("fail", "SPF_MISSING", "No v=spf1 TXT record is published for " + domain + ".");
    fix(domain, "v=spf1 include:_spf.google.com ~all", "Publish one SPF record that lists every service sending mail for the domain. Replace the include with your own mail provider.");
    return out;
  }
  const parsed = parseSpfRecord(records[0]);
  out.mechanisms = parsed.terms.map((t) => t.raw);
  out.directLookups = parsed.terms.filter(countsLookup).length;
  out.ptr = parsed.terms.some((t) => t.kind === "mechanism" && t.name === "ptr");
  const all = parsed.terms.find((t) => t.kind === "mechanism" && t.name === "all");
  const redirect = parsed.terms.find((t) => t.kind === "modifier" && t.name === "redirect");
  out.redirect = redirect ? redirect.value : null;
  if (all) { out.allQualifier = all.qualifier + "all"; out.policy = QUALIFIER_POLICY[all.qualifier]; }
  else out.policy = redirect ? "redirect" : "implicit-neutral";

  if (records.length > 1) {
    out.permerror = true;
    add("fail", "SPF_MULTIPLE", records.length + " v=spf1 records are published; RFC 7208 section 4.5 requires exactly one and receivers return permerror.");
    fix(domain, mergeSpfRecords(records), "Merge every SPF record into one v=spf1 record and delete the extra SPF TXT records.");
  }
  const state = { count: 0, stack: new Set(), cycles: [], missingIncludes: [], nestedMultiple: [], depthExceeded: false, terms: [] };
  await walkSpf(dns, domain, state, 0);
  out.recursiveLookups = state.count;
  out.lookupTerms = state.terms;
  out.cycles = state.cycles;
  out.missingIncludes = state.missingIncludes;
  if (state.count > SPF_LOOKUP_LIMIT) {
    out.permerror = true;
    add("fail", "SPF_LOOKUP_LIMIT", "SPF evaluation needs " + state.count + " DNS lookups across include and redirect chains, above the RFC 7208 limit of 10; receivers return permerror.");
    fix(domain, stripAll(records[0]) + " " + (all && all.qualifier !== "+" ? all.qualifier : "-") + "all", "Reduce DNS lookups to 10 or fewer: replace nested include chains with ip4 and ip6 ranges, or remove unused includes.");
  } else {
    add("pass", "SPF_LOOKUPS", "SPF evaluation uses " + state.count + " of 10 allowed DNS lookups.");
  }
  if (state.cycles.length) add("warn", "SPF_INCLUDE_CYCLE", "SPF include or redirect cycle detected at " + state.cycles.join(", ") + ".");
  for (const m of state.missingIncludes) add("warn", "SPF_INCLUDE_MISSING", "Included SPF domain " + m + " publishes no v=spf1 record.");
  if (out.ptr) {
    add("warn", "SPF_PTR_DEPRECATED", "The ptr mechanism is deprecated by RFC 7208 section 5.5 and is slow to evaluate.");
    fix(domain, "v=spf1 " + parsed.terms.filter((t) => !(t.kind === "mechanism" && t.name === "ptr")).map((t) => t.raw).join(" "), "Remove the ptr mechanism and list the sending hosts with ip4, ip6, a, or mx.");
  }
  if (out.policy === "fail") add("pass", "SPF_ALL_FAIL", "SPF ends in -all, so unauthorized senders hard fail.");
  else if (out.policy === "softfail") add("warn", "SPF_ALL_SOFTFAIL", "SPF ends in ~all, which marks unauthorized senders as softfail; -all is the strongest policy.");
  else if (out.policy === "neutral") {
    add("warn", "SPF_ALL_NEUTRAL", "SPF ends in ?all, which gives receivers no signal about unauthorized senders.");
    fix(domain, stripAll(records[0]) + " -all", "Replace ?all with -all.");
  } else if (out.policy === "pass") {
    add("fail", "SPF_ALL_PASS", "SPF ends in +all, which authorizes every sender on the internet.");
    fix(domain, stripAll(records[0]) + " -all", "Replace +all with -all.");
  } else if (out.policy === "redirect") add("pass", "SPF_REDIRECT", "SPF uses redirect=" + out.redirect + ".");
  else {
    add("warn", "SPF_NO_ALL", "SPF has no all mechanism and no redirect, so it defaults to neutral.");
    fix(domain, records[0] + " -all", "Append -all to the SPF record.");
  }
  if (records.length === 1) add("pass", "SPF_PRESENT", "One v=spf1 record is published.");
  return out;
}

// ---------------------------------------------------------------------------
// DMARC (RFC 7489)
// ---------------------------------------------------------------------------

export function parseTagRecord(record) {
  const tags = {};
  for (const part of String(record ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim().toLowerCase();
    if (!(k in tags)) tags[k] = part.slice(i + 1).trim();
  }
  return tags;
}

const DMARC_POLICIES = new Set(["none", "quarantine", "reject"]);

async function auditDmarc(dns, domain, add, fix) {
  const host = "_dmarc." + domain;
  const records = (await dns.txt(host)).filter((r) => /^v=DMARC1(\s*;|\s*$)/i.test(r));
  const out = { found: records.length > 0, host, count: records.length, records, record: records[0] ?? null, tags: {}, policy: null, subdomainPolicy: null, pct: null, adkim: null, aspf: null, rua: [], ruf: [], fo: null };
  const recommended = (view) => "v=DMARC1; p=reject; pct=100; rua=" + (view?.rua?.length ? view.rua.join(",") : "mailto:dmarc@" + domain);
  if (!records.length) {
    add("fail", "DMARC_MISSING", "No v=DMARC1 TXT record is published at " + host + ".");
    fix(host, recommended(null), "Publish a DMARC record with p=reject and an aggregate report address.");
    return out;
  }
  const tags = parseTagRecord(records[0]);
  const list = (v) => (v ? v.split(",").map((x) => x.trim()).filter(Boolean) : []);
  const p = tags.p ? tags.p.toLowerCase() : null;
  const pct = tags.pct === undefined ? 100 : (/^\d+$/.test(tags.pct) ? Number(tags.pct) : null);
  Object.assign(out, {
    tags, policy: p, subdomainPolicy: tags.sp ? tags.sp.toLowerCase() : p, pct,
    adkim: (tags.adkim ?? "r").toLowerCase(), aspf: (tags.aspf ?? "r").toLowerCase(),
    rua: list(tags.rua), ruf: list(tags.ruf), fo: tags.fo ?? "0",
  });
  if (records.length > 1) add("fail", "DMARC_MULTIPLE", records.length + " DMARC records are published at " + host + "; receivers ignore DMARC when more than one exists.");
  if (!p || !DMARC_POLICIES.has(p)) {
    add("fail", "DMARC_INVALID_POLICY", "DMARC record has no valid p tag (none, quarantine, or reject).");
    fix(host, recommended(out), "Set p=reject.");
  } else if (p === "none") {
    add("warn", "DMARC_POLICY_NONE", "DMARC p=none only monitors and applies no protection against spoofing.");
    fix(host, records[0].replace(/(\bp\s*=\s*)none/i, "$1quarantine"), "Move from p=none to p=quarantine, then p=reject once reports confirm legitimate mail passes.");
  } else if (p === "quarantine") add("pass", "DMARC_POLICY_QUARANTINE", "DMARC p=quarantine sends failing mail to spam.");
  else add("pass", "DMARC_POLICY_REJECT", "DMARC p=reject blocks failing mail.");
  if (pct === null || pct > 100) {
    add("warn", "DMARC_PCT_INVALID", "DMARC pct value is not an integer from 0 to 100.");
  } else if (pct < 100) {
    add("warn", "DMARC_PCT_PARTIAL", "DMARC pct=" + pct + " applies the policy to only " + pct + " percent of mail.");
    fix(host, /pct\s*=/i.test(records[0]) ? records[0].replace(/pct\s*=\s*\d+/i, "pct=100") : records[0], "Set pct=100 so the policy applies to all mail.");
  }
  if (tags.sp && DMARC_POLICIES.has(tags.sp.toLowerCase()) && p && DMARC_POLICIES.has(p)) {
    const rank = { none: 0, quarantine: 1, reject: 2 };
    if (rank[tags.sp.toLowerCase()] < rank[p]) add("warn", "DMARC_SUBDOMAIN_WEAKER", "DMARC sp=" + tags.sp.toLowerCase() + " is weaker than p=" + p + ".");
  }
  if (!out.rua.length) {
    add("warn", "DMARC_NO_RUA", "DMARC record has no rua aggregate report address.");
    fix(host, records[0].replace(/;?\s*$/, "") + "; rua=mailto:dmarc@" + domain, "Add a rua address to receive aggregate DMARC reports.");
  } else add("pass", "DMARC_RUA", "DMARC aggregate reports go to " + out.rua.join(", ") + ".");
  return out;
}

// ---------------------------------------------------------------------------
// DKIM (RFC 6376)
// ---------------------------------------------------------------------------

function rsaModulusBits(der) {
  try {
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "rsa") return null;
    return key.asymmetricKeyDetails?.modulusLength ?? null;
  } catch {
    return null;
  }
}

export function inspectDkimRecord(record) {
  const tags = parseTagRecord(record);
  const pRaw = "p" in tags ? tags.p.replace(/\s+/g, "") : null;
  const k = (tags.k ?? "rsa").toLowerCase();
  const out = { record, keyType: k, keyBits: null, revoked: false, testing: /(^|:)y(:|$)/i.test(tags.t ?? "") };
  if (pRaw === null || pRaw === "") { out.revoked = true; return out; }
  if (k === "rsa") {
    try { out.keyBits = rsaModulusBits(Buffer.from(pRaw, "base64")); } catch { out.keyBits = null; }
  } else if (k === "ed25519") out.keyBits = 256;
  return out;
}

async function auditDkim(dns, domain, selectors, add, fix) {
  const results = [];
  for (const sel of selectors) {
    const host = sel + "._domainkey." + domain;
    let txt = await dns.txt(host);
    let cname = [];
    let record = txt.find((r) => /^v=DKIM1\b/i.test(r) || /(^|;)\s*p\s*=/i.test(r)) ?? null;
    if (!record) {
      cname = await dns.cname(host);
      if (cname.length) {
        txt = await dns.txt(cname[0]);
        record = txt.find((r) => /^v=DKIM1\b/i.test(r) || /(^|;)\s*p\s*=/i.test(r)) ?? null;
      }
    }
    const entry = { selector: sel, host, state: "missing", cname: cname[0] ?? null, record, keyType: null, keyBits: null };
    if (record) {
      const info = inspectDkimRecord(record);
      entry.keyType = info.keyType;
      entry.keyBits = info.keyBits;
      entry.state = info.revoked ? "revoked" : "published";
    } else if (cname.length) entry.state = "delegated";
    results.push(entry);
    if (entry.state === "published") {
      if (entry.keyType === "rsa" && entry.keyBits !== null && entry.keyBits < 2048) {
        add("warn", "DKIM_SHORT_KEY", "DKIM selector " + sel + " uses a " + entry.keyBits + " bit RSA key; 2048 bits is recommended.");
        fix(host, "v=DKIM1; k=rsa; p=<new 2048 bit public key from your mail provider>", "Rotate selector " + sel + " to a 2048 bit RSA key.");
      } else add("pass", "DKIM_PUBLISHED", "DKIM selector " + sel + " publishes a " + (entry.keyBits ? entry.keyBits + " bit " : "") + entry.keyType + " key.");
    } else if (entry.state === "delegated") add("pass", "DKIM_DELEGATED", "DKIM selector " + sel + " is a CNAME to " + entry.cname + ".");
    else if (entry.state === "revoked") {
      add("warn", "DKIM_REVOKED", "DKIM selector " + sel + " publishes an empty p= value, which revokes the key.");
      fix(host, "v=DKIM1; k=rsa; p=<public key from your mail provider>", "Publish the active public key for selector " + sel + " or sign with another selector.");
    } else {
      add("warn", "DKIM_MISSING", "No DKIM key is published at " + host + ".");
      fix(host, "v=DKIM1; k=rsa; p=<public key from your mail provider>", "Enable DKIM signing at your mail provider and publish the selector record it provides.");
    }
  }
  const found = results.filter((r) => r.state === "published" || r.state === "delegated").map((r) => r.selector);
  return { checked: selectors.length > 0, selectorsChecked: [...selectors], found, selectors: results };
}

// ---------------------------------------------------------------------------
// BIMI and MTA-STS presence
// ---------------------------------------------------------------------------

async function auditBimi(dns, domain, dmarc, add, fix) {
  const host = "default._bimi." + domain;
  const records = (await dns.txt(host)).filter((r) => /^v=BIMI1\b/i.test(r));
  const out = { present: records.length > 0, host, record: records[0] ?? null, logoUrl: null, authorityUrl: null };
  if (!records.length) {
    add("info", "BIMI_ABSENT", "No BIMI record is published at " + host + ".");
    fix(host, "v=BIMI1; l=https://" + domain + "/bimi/logo.svg; a=", "Optional: publish a BIMI logo for supporting inboxes, which requires DMARC p=quarantine or p=reject.");
    return out;
  }
  const tags = parseTagRecord(records[0]);
  out.logoUrl = tags.l || null;
  out.authorityUrl = tags.a || null;
  add("pass", "BIMI_PRESENT", "BIMI record is published at " + host + ".");
  if (!(dmarc.policy === "quarantine" || dmarc.policy === "reject")) add("info", "BIMI_DMARC_NOT_ENFORCED", "BIMI logos display only when DMARC is p=quarantine or p=reject.");
  return out;
}

async function auditMtaSts(dns, domain, add, fix) {
  const host = "_mta-sts." + domain;
  const records = (await dns.txt(host)).filter((r) => /^v=STSv1\b/i.test(r));
  const tags = records.length ? parseTagRecord(records[0]) : {};
  const out = { present: records.length > 0, host, record: records[0] ?? null, id: tags.id ?? null, policyUrl: "https://mta-sts." + domain + "/.well-known/mta-sts.txt" };
  if (records.length) add("pass", "MTA_STS_PRESENT", "MTA-STS record is published at " + host + (out.id ? " (id=" + out.id + ")" : "") + ".");
  else {
    add("info", "MTA_STS_ABSENT", "No MTA-STS record is published at " + host + ".");
    fix(host, "v=STSv1; id=" + new Date().toISOString().slice(0, 10).replace(/-/g, "") + "01", "Optional: publish MTA-STS and serve the policy file at " + out.policyUrl + " to require TLS for inbound mail.");
  }
  return out;
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

export function scoreAudit(a) {
  let s = 0;
  if (a.mx.records.length) s += 10;
  const spf = a.spf;
  if (spf.found) {
    s += 10;
    if (spf.count === 1) s += 5;
    s += { fail: 12, softfail: 8, redirect: 8, neutral: 3, "implicit-neutral": 3, pass: 0 }[spf.policy] ?? 0;
    if (spf.recursiveLookups <= SPF_LOOKUP_LIMIT) s += 5;
    if (!spf.ptr) s += 3;
  }
  const d = a.dmarc;
  if (d.found) {
    s += 8;
    s += { reject: 14, quarantine: 10, none: 3 }[d.policy] ?? 0;
    if (d.pct === 100) s += 4;
    else if (typeof d.pct === "number" && d.pct > 0 && d.pct < 100) s += Math.round(4 * d.pct / 100);
    if (d.rua.length) s += 4;
    if (d.count > 1) s -= 8;
  }
  if (a.dkim.checked) {
    const good = a.dkim.selectors.filter((x) => x.state === "published" || x.state === "delegated");
    if (good.length) s += 10;
    if (good.some((x) => x.state === "delegated" || x.keyType !== "rsa" || x.keyBits === null || x.keyBits >= 2048)) s += 5;
  }
  if (a.bimi.present) s += 5;
  if (a.mtaSts.present) s += 5;
  const max = a.dkim.checked ? 100 : 85;
  return Math.max(0, Math.min(100, Math.round((s / max) * 100)));
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

export async function audit(options) {
  const domain = normalizeDomain(options.domain);
  const selectors = Array.isArray(options.selectors) ? options.selectors : parseSelectors(options.selectors);
  const timeoutMs = options.timeoutMs ?? 10000;
  let resolver = options.resolver;
  let source = "live";
  if (!resolver && options.fixture != null) {
    let fx;
    try { fx = JSON.parse(await readFile(options.fixture, "utf8")); }
    catch (e) { throw new UsageError("cannot read fixture " + options.fixture + ": " + e.message); }
    resolver = fixtureResolver(fx);
    source = "fixture";
  }
  if (!resolver) {
    const endpoints = options.dohUrl ? [options.dohUrl] : DOH_ENDPOINTS;
    resolver = liveResolver({ doh: !options.noDoh, dohEndpoints: endpoints, timeoutMs });
  }
  const dns = makeDns(resolver);
  const findings = [];
  const remediation = [];
  const add = (severity, code, message) => findings.push({ severity, code, message });
  const fix = (host, value, reason) => remediation.push({ type: "TXT", host, value, line: host + '. IN TXT "' + value + '"', reason });

  const mxRecords = await dns.mx(domain);
  const nullMx = mxRecords.length > 0 && mxRecords.every((m) => m.exchange === "" || m.exchange === ".");
  if (nullMx) add("info", "MX_NULL", "The domain publishes a null MX (0 .), so it accepts no mail.");
  else if (mxRecords.length) add("pass", "MX_PRESENT", mxRecords.length + " MX record" + (mxRecords.length === 1 ? "" : "s") + ": " + mxRecords.map((m) => m.priority + " " + m.exchange).join(", ") + ".");
  else if (mxRecords.length === 1 && mxRecords[0].exchange === "") add("info", "MX_NULL", "The domain publishes a null MX.");
  else add("warn", "MX_MISSING", "No MX records are published for " + domain + ".");
  const mx = { records: nullMx ? [] : mxRecords, nullMx };

  const spf = await auditSpf(dns, domain, add, fix);
  const dmarc = await auditDmarc(dns, domain, add, fix);
  const dkim = await auditDkim(dns, domain, selectors, add, fix);
  const bimi = await auditBimi(dns, domain, dmarc, add, fix);
  const mtaSts = await auditMtaSts(dns, domain, add, fix);
  for (const e of dns.errors) add("warn", "DNS_LOOKUP_ERROR", e.type + " lookup for " + e.name + " failed: " + e.error + ".");

  const parts = { mx, spf, dmarc, dkim, bimi, mtaSts };
  const score = scoreAudit(parts);
  const verdict = findings.some((f) => f.severity === "fail") ? "FAIL" : findings.some((f) => f.severity === "warn") ? "WARN" : "PASS";
  const order = { fail: 0, warn: 1, info: 2, pass: 3 };
  findings.sort((x, y) => order[x.severity] - order[y.severity]);
  return {
    ok: verdict !== "FAIL",
    tool: "email-auth-spf-dmarc-checker",
    version: VERSION,
    domain,
    source,
    resolver: source === "fixture" ? "fixture" : resolver.stats?.dohUsed ? "system+doh" : options.noDoh ? "system" : "system",
    score,
    verdict,
    exitCode: verdict === "FAIL" ? 1 : 0,
    mx,
    spf,
    dmarc,
    dkim,
    bimi,
    mtaSts,
    findings,
    remediation,
    checkedAt: new Date().toISOString(),
  };
}

export function formatText(r) {
  const L = [];
  L.push("email-auth-spf-dmarc-checker " + r.version + ": " + r.domain);
  L.push("Verdict: " + r.verdict + "   Score: " + r.score + "/100   Source: " + r.source + " (" + r.resolver + ")");
  L.push("");
  L.push("MX:      " + (r.mx.records.map((m) => m.priority + " " + m.exchange).join(", ") || "(none)"));
  L.push("SPF:     " + (r.spf.found ? r.spf.record : "(none)"));
  if (r.spf.found) L.push("         records " + r.spf.count + ", policy " + (r.spf.allQualifier ?? r.spf.policy) + ", DNS lookups " + r.spf.recursiveLookups + "/10" + (r.spf.ptr ? ", ptr present" : ""));
  L.push("DMARC:   " + (r.dmarc.found ? r.dmarc.record : "(none)"));
  if (r.dmarc.found) L.push("         p=" + r.dmarc.policy + ", sp=" + r.dmarc.subdomainPolicy + ", pct=" + r.dmarc.pct + ", adkim=" + r.dmarc.adkim + ", aspf=" + r.dmarc.aspf + ", fo=" + r.dmarc.fo);
  if (r.dkim.checked) for (const s of r.dkim.selectors) L.push("DKIM:    " + s.selector + " " + s.state + (s.keyBits ? " (" + s.keyBits + " bit " + s.keyType + ")" : ""));
  else L.push("DKIM:    (no selectors requested; pass --dkim-selector <csv>)");
  L.push("BIMI:    " + (r.bimi.present ? r.bimi.record : "(none)"));
  L.push("MTA-STS: " + (r.mtaSts.present ? r.mtaSts.record : "(none)"));
  L.push("");
  L.push("Findings:");
  for (const f of r.findings) L.push("  [" + f.severity.toUpperCase().padEnd(4) + "] " + f.code + ": " + f.message);
  if (r.remediation.length) {
    L.push("");
    L.push("DNS TXT remediation:");
    for (const m of r.remediation) { L.push("  " + m.line); L.push("    " + m.reason); }
  }
  return L.join("\n");
}
