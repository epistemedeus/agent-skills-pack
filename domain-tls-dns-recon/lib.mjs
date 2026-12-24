// domain-tls-dns-recon library. Zero dependencies, Node 22 built-ins only.
// Read-only DNS, SPF, DMARC, TLS certificate, and RDAP domain reconnaissance.
import dnsPromises from "node:dns/promises";
import tls from "node:tls";
import net from "node:net";
import { domainToASCII } from "node:url";
import { readFile } from "node:fs/promises";

export const VERSION = "1.0.0";
export const DEFAULT_RDAP_BASE = "https://rdap.org";
export const QA_HEADER = { "x-pilot-qa": "1" };

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

// ---------------------------------------------------------------------------
// Domain normalization and validation
// ---------------------------------------------------------------------------

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function normalizeDomain(input) {
  if (typeof input !== "string" || !input.trim()) throw new UsageError("missing <domain-or-url>");
  let s = input.trim();
  let urlPort = null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    let u;
    try {
      u = new URL(s);
    } catch {
      throw new UsageError("invalid URL: " + input);
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new UsageError("unsupported URL scheme " + u.protocol + " (use http or https)");
    s = u.hostname;
    if (u.port) urlPort = Number(u.port);
  } else {
    s = s.split(/[/?#]/)[0];
    if (s.includes("@")) s = s.slice(s.lastIndexOf("@") + 1);
    const m = /^([^:\[\]]+):(\d{1,5})$/.exec(s);
    if (m) {
      s = m[1];
      urlPort = Number(m[2]);
    }
  }
  s = s.replace(/\.$/, "");
  if (!s) throw new UsageError("invalid domain: empty hostname");
  if (s.startsWith("[") || net.isIP(s)) throw new UsageError("IP addresses are not accepted, pass a domain name: " + s);
  const ascii = domainToASCII(s).toLowerCase();
  if (!ascii) throw new UsageError("invalid domain: " + input);
  if (net.isIP(ascii)) throw new UsageError("IP addresses are not accepted, pass a domain name: " + s);
  if (ascii.length > 253) throw new UsageError("invalid domain: longer than 253 characters");
  const labels = ascii.split(".");
  if (labels.length < 2) throw new UsageError("invalid domain: " + ascii + " (a domain needs at least two labels)");
  for (const l of labels) {
    if (!LABEL.test(l)) throw new UsageError("invalid domain: " + ascii + " (bad label " + JSON.stringify(l) + ")");
  }
  const tld = labels[labels.length - 1];
  if (!/[a-z]/.test(tld) && !tld.startsWith("xn--")) throw new UsageError("invalid domain: " + ascii + " (numeric top level label)");
  if (urlPort != null && (!Number.isInteger(urlPort) || urlPort < 1 || urlPort > 65535)) throw new UsageError("invalid port in input: " + urlPort);
  return { domain: ascii, urlPort };
}

// ---------------------------------------------------------------------------
// SPF
// ---------------------------------------------------------------------------

const LOOKUP_MECHS = new Set(["include", "a", "mx", "ptr", "exists"]);

export function countSpfLookups(record) {
  let n = 0;
  for (const term of record.trim().split(/\s+/).slice(1)) {
    const t = term.replace(/^[+\-~?]/, "").toLowerCase();
    if (t.startsWith("redirect=")) { n++; continue; }
    if (t.startsWith("exp=")) continue;
    const name = t.split(/[:/=]/)[0];
    if (LOOKUP_MECHS.has(name)) n++;
  }
  return n;
}

export function parseSpf(txtRecords) {
  const all = (txtRecords ?? []).map((r) => (Array.isArray(r) ? r.join("") : String(r)).trim());
  const records = all.filter((r) => /^v=spf1(\s|$)/i.test(r));
  if (records.length === 0) return { found: false, count: 0, records: [] };
  const record = records[0];
  const terms = record.split(/\s+/).slice(1);
  let terminal = null;
  let redirect = null;
  const mechanisms = [];
  for (const term of terms) {
    const m = /^([+\-~?])?(.*)$/.exec(term);
    const q = m[1] || "+";
    const body = m[2];
    const lower = body.toLowerCase();
    if (lower === "all") { terminal = q + "all"; continue; }
    if (lower.startsWith("redirect=")) { redirect = body.slice(9); continue; }
    mechanisms.push(term);
  }
  const lookupCount = countSpfLookups(record);
  const policy = terminal
    ? { "-all": "strict", "~all": "softfail", "?all": "neutral", "+all": "unsafe" }[terminal]
    : redirect ? "redirect" : "implicit-neutral";
  return { found: true, count: records.length, records, record, mechanisms, terminal, policy, redirect, lookupCount, lookupLimit: 10 };
}

// ---------------------------------------------------------------------------
// DMARC
// ---------------------------------------------------------------------------

export function parseDmarc(txtRecords) {
  const all = (txtRecords ?? []).map((r) => (Array.isArray(r) ? r.join("") : String(r)).trim());
  const records = all.filter((r) => /^v=DMARC1(\s*;|\s*$)/i.test(r));
  if (records.length === 0) return { found: false, count: 0, records: [] };
  const record = records[0];
  const tags = {};
  for (const part of record.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    tags[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  const p = tags.p ? tags.p.toLowerCase() : null;
  return {
    found: true,
    count: records.length,
    records,
    record,
    tags,
    policy: p,
    subdomainPolicy: tags.sp ? tags.sp.toLowerCase() : null,
    pct: tags.pct != null && /^\d+$/.test(tags.pct) ? Number(tags.pct) : 100,
    rua: tags.rua ? tags.rua.split(",").map((x) => x.trim()).filter(Boolean) : [],
    ruf: tags.ruf ? tags.ruf.split(",").map((x) => x.trim()).filter(Boolean) : [],
    adkim: tags.adkim ?? "r",
    aspf: tags.aspf ?? "r",
  };
}

// ---------------------------------------------------------------------------
// RDAP
// ---------------------------------------------------------------------------

function vcardValue(entity, prop) {
  const arr = entity?.vcardArray?.[1];
  if (!Array.isArray(arr)) return null;
  const hit = arr.find((x) => Array.isArray(x) && x[0] === prop);
  if (!hit) return null;
  const v = hit[3];
  return Array.isArray(v) ? v.join(" ") : v == null ? null : String(v);
}

function findRegistrar(entities) {
  for (const e of entities ?? []) {
    if ((e.roles ?? []).includes("registrar")) return e;
    const nested = findRegistrar(e.entities);
    if (nested) return nested;
  }
  return null;
}

export function parseRdap(json, now = Date.now()) {
  if (!json || typeof json !== "object") return null;
  const reg = findRegistrar(json.entities);
  const events = {};
  for (const ev of json.events ?? []) if (ev?.eventAction) events[ev.eventAction] = ev.eventDate ?? null;
  const expiration = events.expiration ?? null;
  const expMs = expiration ? Date.parse(expiration) : NaN;
  return {
    handle: json.handle ?? null,
    ldhName: json.ldhName ?? null,
    registrar: reg ? vcardValue(reg, "fn") ?? vcardValue(reg, "org") ?? null : null,
    registrarIanaId: reg ? (reg.publicIds ?? []).find((p) => /iana/i.test(p.type ?? ""))?.identifier ?? null : null,
    registration: events.registration ?? null,
    expiration,
    lastChanged: events["last changed"] ?? null,
    daysToExpiration: Number.isFinite(expMs) ? Math.floor((expMs - now) / 86_400_000) : null,
    status: json.status ?? [],
    nameservers: (json.nameservers ?? []).map((n) => String(n.ldhName ?? n.unicodeName ?? "").toLowerCase()).filter(Boolean),
    dnssec: json.secureDNS ? Boolean(json.secureDNS.delegationSigned) : null,
  };
}

export function rdapQueryUrl(base, domain) {
  const b = base.replace(/\/+$/, "");
  if (b.includes("{domain}")) return b.replace("{domain}", encodeURIComponent(domain));
  if (/\/domain$/.test(b)) return b + "/" + encodeURIComponent(domain);
  return b + "/domain/" + encodeURIComponent(domain);
}

// ---------------------------------------------------------------------------
// Collectors
// ---------------------------------------------------------------------------

function withTimeout(promise, ms, label) {
  let t;
  const timeout = new Promise((_, rej) => {
    t = setTimeout(() => rej(Object.assign(new Error(label + " timed out after " + ms + " ms"), { code: "ETIMEOUT" })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

async function query(fn, ...args) {
  try {
    return { ok: true, records: await fn(...args) };
  } catch (e) {
    const code = e.code ?? "ERROR";
    if (code === "ENODATA" || code === "ENOTFOUND" || code === "ENOENT") return { ok: true, records: [], empty: code };
    return { ok: false, records: [], error: code };
  }
}

// DNS-over-HTTPS fallback (RFC 8484 JSON) for resolvers that answer only A queries.
export const DOH_ENDPOINTS = ["https://cloudflare-dns.com/dns-query", "https://dns.google/resolve"];
const DOH_TYPES = { A: 1, NS: 2, MX: 15, TXT: 16, AAAA: 28 };

function unquoteTxt(data) {
  const chunks = [];
  const re = /"((?:[^"\\]|\\.)*)"/g;
  let m;
  while ((m = re.exec(data))) chunks.push(m[1].replace(/\\(\d{3}|.)/g, (_, c) => (/^\d{3}$/.test(c) ? String.fromCharCode(Number(c)) : c)));
  return chunks.length ? chunks : [data];
}

export async function dohQuery(name, type, timeoutMs, endpoints = DOH_ENDPOINTS) {
  let lastErr = null;
  for (const ep of endpoints) {
    try {
      const u = ep + "?name=" + encodeURIComponent(name) + "&type=" + type;
      const res = await fetch(u, { headers: { accept: "application/dns-json", ...QA_HEADER }, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) { lastErr = "HTTP " + res.status; continue; }
      const j = await res.json();
      if (j.Status === 3) return { ok: true, records: [], empty: "NXDOMAIN", via: ep };
      if (j.Status !== 0) { lastErr = "DNS status " + j.Status; continue; }
      const want = DOH_TYPES[type];
      const answers = (j.Answer ?? []).filter((a) => a.type === want);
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
      lastErr = e.name === "TimeoutError" ? "DoH timeout" : String(e.cause?.code ?? e.message);
    }
  }
  return { ok: false, records: [], error: "DoH failed: " + lastErr };
}

export function systemResolver({ doh = true, dohEndpoints = DOH_ENDPOINTS, timeoutMs = 10000 } = {}) {
  const r = new dnsPromises.Resolver();
  const wrap = (type, fn) => async (d) => {
    const sys = await query(fn, d);
    if (sys.ok && sys.records.length > 0) return sys.records;
    if (!doh) {
      if (!sys.ok) throw Object.assign(new Error(sys.error), { code: sys.error });
      return sys.records;
    }
    const h = await dohQuery(d, type, timeoutMs, dohEndpoints);
    if (h.ok) {
      h.records.doh = true;
      return h.records;
    }
    if (!sys.ok) throw Object.assign(new Error(sys.error), { code: sys.error });
    return sys.records;
  };
  return {
    A: wrap("A", (d) => r.resolve4(d)),
    AAAA: wrap("AAAA", (d) => r.resolve6(d)),
    MX: wrap("MX", (d) => r.resolveMx(d)),
    NS: wrap("NS", (d) => r.resolveNs(d)),
    TXT: wrap("TXT", (d) => r.resolveTxt(d)),
  };
}

// Fixture resolver: { "A": [...], "AAAA": [...], "MX": [...], "NS": [...], "TXT": [[...]], "_dmarc.example.com TXT": [[...]] }
export function fixtureResolver(dnsFixture) {
  const fx = dnsFixture ?? {};
  const pick = (d, type) => {
    const key = d + " " + type;
    if (key in fx) return fx[key];
    return type in fx && !d.startsWith("_dmarc.") ? fx[type] : [];
  };
  const make = (type) => async (d) => {
    const v = pick(d.toLowerCase(), type);
    if (v && typeof v === "object" && !Array.isArray(v) && v.error) throw Object.assign(new Error(v.error), { code: v.error });
    return v ?? [];
  };
  return { A: make("A"), AAAA: make("AAAA"), MX: make("MX"), NS: make("NS"), TXT: make("TXT") };
}

export async function collectDns(domain, resolver, timeoutMs) {
  const names = ["A", "AAAA", "MX", "NS", "TXT"];
  const results = await Promise.all(names.map((n) => withTimeout(query(resolver[n], domain), timeoutMs, n + " lookup").catch((e) => ({ ok: false, records: [], error: e.code ?? "ERROR" }))));
  const dmarc = await withTimeout(query(resolver.TXT, "_dmarc." + domain), timeoutMs, "DMARC lookup").catch((e) => ({ ok: false, records: [], error: e.code ?? "ERROR" }));
  const out = { queried: domain };
  names.forEach((n, i) => (out[n] = results[i]));
  out.DMARC_TXT = dmarc;
  out.viaDoh = [...names.map((n) => out[n]), dmarc].some((x) => x.records.doh);
  out.A.records = out.A.records.map(String);
  out.AAAA.records = out.AAAA.records.map(String);
  out.MX.records = [...out.MX.records].sort((a, b) => a.priority - b.priority).map((m) => ({ priority: m.priority, exchange: String(m.exchange).toLowerCase().replace(/\.$/, "") || "." }));
  out.NS.records = out.NS.records.map((n) => String(n).toLowerCase().replace(/\.$/, "")).sort();
  out.TXT.records = out.TXT.records.map((r) => (Array.isArray(r) ? r.join("") : String(r)));
  out.DMARC_TXT.records = out.DMARC_TXT.records.map((r) => (Array.isArray(r) ? r.join("") : String(r)));
  return out;
}

export function collectTls({ host, port, servername, timeoutMs, now = Date.now(), ca }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch {}
      resolve(v);
    };
    const opts = { host, port, servername: net.isIP(servername) ? undefined : servername, rejectUnauthorized: false, ALPNProtocols: ["h2", "http/1.1"] };
    if (ca) opts.ca = ca;
    const socket = tls.connect(opts);
    const timer = setTimeout(() => finish({ ok: false, error: "TLS connection timed out after " + timeoutMs + " ms", host, port }), timeoutMs);
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate(false);
      if (!cert || Object.keys(cert).length === 0) return finish({ ok: false, error: "no peer certificate presented", host, port });
      const to = Date.parse(cert.valid_to);
      const from = Date.parse(cert.valid_from);
      const cipher = socket.getCipher();
      const nameCheck = tls.checkServerIdentity(servername, cert);
      finish({
        ok: true,
        host,
        port,
        servername,
        handshakeMs: Date.now() - started,
        protocol: socket.getProtocol(),
        cipher: cipher ? { name: cipher.name, version: cipher.version } : null,
        alpnProtocol: socket.alpnProtocol || null,
        authorized: socket.authorized,
        authorizationError: socket.authorized ? null : String(socket.authorizationError ?? "unknown"),
        hostnameMatches: !nameCheck,
        hostnameError: nameCheck ? nameCheck.message : null,
        certificate: {
          subject: cert.subject ?? null,
          issuer: cert.issuer ?? null,
          subjectaltname: cert.subjectaltname ?? null,
          valid_from: Number.isFinite(from) ? new Date(from).toISOString() : cert.valid_from,
          valid_to: Number.isFinite(to) ? new Date(to).toISOString() : cert.valid_to,
          daysRemaining: Number.isFinite(to) ? Math.floor((to - now) / 86_400_000) : null,
          notYetValid: Number.isFinite(from) ? from > now : false,
          serialNumber: cert.serialNumber ?? null,
          fingerprint256: cert.fingerprint256 ?? null,
        },
      });
    });
    socket.once("error", (e) => finish({ ok: false, error: e.code ? e.code + ": " + e.message : e.message, host, port }));
  });
}

export async function collectRdap(domain, base, timeoutMs, now = Date.now()) {
  const url = rdapQueryUrl(base, domain);
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/rdap+json, application/json", "user-agent": "domain-tls-dns-recon/" + VERSION, ...QA_HEADER },
    });
    if (res.status === 404) return { ok: false, url, status: 404, error: "RDAP returned 404 (domain not found in registry)" };
    if (!res.ok) return { ok: false, url, status: res.status, error: "RDAP returned HTTP " + res.status };
    const json = await res.json();
    return { ok: true, url, finalUrl: res.url, status: res.status, ...parseRdap(json, now) };
  } catch (e) {
    return { ok: false, url, error: e.name === "TimeoutError" ? "RDAP timed out after " + timeoutMs + " ms" : String(e.cause?.code ?? e.message) };
  }
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

const WEIGHT = { fail: 30, warn: 10, pass: 0 };

export function evaluate({ dns, spf, dmarc, tlsResult, rdap, minTlsDays }) {
  const findings = [];
  const add = (severity, code, message) => findings.push({ severity, code, message });

  if (dns) {
    const a = dns.A.records.length;
    const aaaa = dns.AAAA.records.length;
    if (!dns.A.ok && !dns.AAAA.ok) add("fail", "DNS_LOOKUP_FAILED", "A and AAAA lookups failed (" + dns.A.error + ", " + dns.AAAA.error + ")");
    else if (a + aaaa === 0) add("fail", "DNS_NO_ADDRESS", "domain has no A or AAAA records");
    else add("pass", "DNS_ADDRESS", "resolves to " + a + " IPv4 and " + aaaa + " IPv6 address(es)");
    if (dns.NS.records.length === 0) add("warn", "DNS_NO_NS", "no NS records found");
    else add("pass", "DNS_NS", dns.NS.records.length + " nameserver(s): " + dns.NS.records.join(", "));
    if (dns.MX.records.length === 0) add("warn", "DNS_NO_MX", "no MX records found");
    else add("pass", "DNS_MX", dns.MX.records.length + " MX record(s), primary " + dns.MX.records[0].exchange);

    if (!dns.TXT.ok) add("warn", "SPF_LOOKUP_FAILED", "TXT lookup failed (" + dns.TXT.error + ")");
    else if (!spf.found) add("warn", "SPF_MISSING", "no v=spf1 record published");
    else {
      if (spf.count > 1) add("fail", "SPF_MULTIPLE", spf.count + " v=spf1 records published; RFC 7208 requires exactly one (permerror)");
      else add("pass", "SPF_PRESENT", "SPF record: " + spf.record);
      if (spf.policy === "strict") add("pass", "SPF_ALL_STRICT", "terminal policy -all (strict fail)");
      else if (spf.policy === "softfail") add("warn", "SPF_ALL_SOFTFAIL", "terminal policy ~all (softfail)");
      else if (spf.policy === "neutral") add("warn", "SPF_ALL_NEUTRAL", "terminal policy ?all (neutral)");
      else if (spf.policy === "unsafe") add("fail", "SPF_ALL_UNSAFE", "terminal policy +all allows any sender");
      else if (spf.policy === "redirect") add("pass", "SPF_REDIRECT", "policy delegated by redirect=" + spf.redirect);
      else add("warn", "SPF_NO_ALL", "no all mechanism or redirect; unmatched senders default to neutral");
      if (spf.lookupCount > 10) add("warn", "SPF_LOOKUP_LIMIT", spf.lookupCount + " DNS-querying terms exceed the RFC 7208 limit of 10");
      else add("pass", "SPF_LOOKUPS", spf.lookupCount + " of 10 allowed DNS-querying terms");
    }

    if (!dns.DMARC_TXT.ok) add("warn", "DMARC_LOOKUP_FAILED", "_dmarc TXT lookup failed (" + dns.DMARC_TXT.error + ")");
    else if (!dmarc.found) add("warn", "DMARC_MISSING", "no v=DMARC1 record at _dmarc." + dns.queried);
    else {
      if (dmarc.count > 1) add("warn", "DMARC_MULTIPLE", dmarc.count + " DMARC records published; receivers ignore DMARC when more than one exists");
      if (dmarc.policy === "none") add("warn", "DMARC_POLICY_NONE", "p=none is monitoring only and does not stop spoofed mail");
      else if (dmarc.policy === "quarantine" || dmarc.policy === "reject") add("pass", "DMARC_ENFORCED", "DMARC policy p=" + dmarc.policy + (dmarc.pct < 100 ? " at pct=" + dmarc.pct : ""));
      else add("warn", "DMARC_POLICY_INVALID", "DMARC record has no valid p= tag");
      if ((dmarc.policy === "quarantine" || dmarc.policy === "reject") && dmarc.pct < 100) add("warn", "DMARC_PCT_PARTIAL", "pct=" + dmarc.pct + " applies the policy to only part of the mail");
      if (dmarc.rua.length) add("pass", "DMARC_REPORTING", "aggregate reports to " + dmarc.rua.join(", "));
    }
  }

  if (tlsResult) {
    if (!tlsResult.ok) add("fail", "TLS_UNREACHABLE", "TLS handshake failed: " + tlsResult.error);
    else {
      const c = tlsResult.certificate;
      if (c.daysRemaining != null && c.daysRemaining < 0) add("fail", "TLS_EXPIRED", "certificate expired on " + c.valid_to);
      else if (c.notYetValid) add("fail", "TLS_NOT_YET_VALID", "certificate is not valid before " + c.valid_from);
      else if (c.daysRemaining != null && c.daysRemaining < minTlsDays) add("warn", "TLS_EXPIRING_SOON", "certificate expires in " + c.daysRemaining + " day(s), below --min-tls-days " + minTlsDays);
      else add("pass", "TLS_VALIDITY", "certificate valid for " + c.daysRemaining + " more day(s)");
      if (tlsResult.authorized) add("pass", "TLS_TRUSTED", "certificate chain trusted by the system roots");
      else add("warn", "TLS_UNTRUSTED", "certificate chain not trusted: " + tlsResult.authorizationError);
      if (!tlsResult.hostnameMatches) add("warn", "TLS_HOSTNAME_MISMATCH", "certificate does not match " + tlsResult.servername);
      if (tlsResult.protocol === "TLSv1.3" || tlsResult.protocol === "TLSv1.2") add("pass", "TLS_PROTOCOL", "negotiated " + tlsResult.protocol);
      else add("warn", "TLS_LEGACY_PROTOCOL", "negotiated legacy " + tlsResult.protocol);
    }
  }

  if (rdap) {
    if (!rdap.ok) add("warn", "RDAP_UNAVAILABLE", rdap.error);
    else {
      add("pass", "RDAP_FOUND", "registrar " + (rdap.registrar ?? "unknown") + (rdap.expiration ? ", expires " + rdap.expiration : ""));
      if (rdap.daysToExpiration != null && rdap.daysToExpiration < 0) add("fail", "RDAP_EXPIRED", "domain registration expired on " + rdap.expiration);
      else if (rdap.daysToExpiration != null && rdap.daysToExpiration < 30) add("warn", "RDAP_EXPIRING_SOON", "domain registration expires in " + rdap.daysToExpiration + " day(s)");
      const hold = (rdap.status ?? []).filter((s) => /hold/i.test(s));
      if (hold.length) add("warn", "RDAP_HOLD", "registry status includes " + hold.join(", "));
    }
  }

  const fails = findings.filter((f) => f.severity === "fail").length;
  const warns = findings.filter((f) => f.severity === "warn").length;
  const score = Math.max(0, 100 - WEIGHT.fail * fails - WEIGHT.warn * warns);
  const verdict = fails ? "FAIL" : warns ? "WARN" : "PASS";
  return { findings, score, verdict, exitCode: fails ? 1 : 0, counts: { pass: findings.length - fails - warns, warn: warns, fail: fails } };
}

// ---------------------------------------------------------------------------
// Top level
// ---------------------------------------------------------------------------

function intFlag(v, name, { min, max, def }) {
  if (v == null) return def;
  if (!/^\d+$/.test(String(v))) throw new UsageError(name + " must be a non-negative integer");
  const n = Number(v);
  if (n < min || n > max) throw new UsageError(name + " must be between " + min + " and " + max);
  return n;
}

export async function recon(opts) {
  const { domain, urlPort } = normalizeDomain(opts.target);
  const port = intFlag(opts.port, "--port", { min: 1, max: 65535, def: urlPort ?? 443 });
  const timeoutMs = intFlag(opts.timeoutMs, "--timeout", { min: 100, max: 120000, def: 10000 });
  const minTlsDays = intFlag(opts.minTlsDays, "--min-tls-days", { min: 0, max: 3650, def: 14 });
  const now = opts.now ?? Date.now();

  let fixture = null;
  if (opts.fixture) {
    try {
      fixture = JSON.parse(await readFile(opts.fixture, "utf8"));
    } catch (e) {
      throw new UsageError("cannot read fixture " + opts.fixture + ": " + e.message);
    }
  }

  const jobs = {};
  if (!opts.skipDns) {
    const resolver = fixture?.dns ? fixtureResolver(fixture.dns) : systemResolver({ doh: !opts.noDoh, dohEndpoints: opts.dohUrl ? [opts.dohUrl] : DOH_ENDPOINTS, timeoutMs });
    jobs.dns = collectDns(domain, resolver, timeoutMs);
  }
  if (!opts.skipTls) {
    if (fixture && "tls" in fixture) jobs.tls = Promise.resolve(fixture.tls);
    else jobs.tls = collectTls({ host: opts.connectHost || domain, port, servername: domain, timeoutMs, now });
  }
  if (!opts.skipRdap) {
    if (fixture && "rdap" in fixture) {
      const f = fixture.rdap;
      jobs.rdap = Promise.resolve(f && f.ok === false ? f : { ok: true, url: "fixture", ...parseRdap(f?.body ?? f, now) });
    } else {
      jobs.rdap = collectRdap(domain, opts.rdapUrl || DEFAULT_RDAP_BASE, timeoutMs, now);
    }
  }
  const keys = Object.keys(jobs);
  const vals = await Promise.all(keys.map((k) => jobs[k]));
  const got = Object.fromEntries(keys.map((k, i) => [k, vals[i]]));

  const dns = got.dns ?? null;
  const spf = dns ? parseSpf(dns.TXT.ok ? dns.TXT.records : []) : null;
  const dmarc = dns ? parseDmarc(dns.DMARC_TXT.ok ? dns.DMARC_TXT.records : []) : null;
  const ev = evaluate({ dns, spf, dmarc, tlsResult: got.tls ?? null, rdap: got.rdap ?? null, minTlsDays });

  const dnsOut = dns
    ? {
        A: dns.A.records, AAAA: dns.AAAA.records, MX: dns.MX.records, NS: dns.NS.records, TXT: dns.TXT.records,
        dmarcTxt: dns.DMARC_TXT.records,
        via: dns.viaDoh ? "dns-over-https fallback" : "system resolver",
        errors: Object.fromEntries(["A", "AAAA", "MX", "NS", "TXT", "DMARC_TXT"].filter((k) => !dns[k].ok).map((k) => [k, dns[k].error])),
      }
    : { skipped: true };

  return {
    report: {
      ok: ev.verdict !== "FAIL",
      verdict: ev.verdict,
      exitCode: ev.exitCode,
      score: ev.score,
      domain,
      input: opts.target,
      port,
      checkedAt: new Date(now).toISOString(),
      minTlsDays,
      dns: dnsOut,
      spf: spf ?? { skipped: true },
      dmarc: dmarc ?? { skipped: true },
      tls: got.tls ?? { skipped: true },
      rdap: got.rdap ?? { skipped: true },
      counts: ev.counts,
      findings: ev.findings,
    },
    exitCode: ev.exitCode,
  };
}

// ---------------------------------------------------------------------------
// Text rendering
// ---------------------------------------------------------------------------

const dn = (o) => (o && typeof o === "object" ? Object.entries(o).map(([k, v]) => k + "=" + v).join(", ") : String(o ?? ""));

export function formatText(r) {
  const L = [];
  L.push("domain-tls-dns-recon " + r.domain + ":" + r.port);
  L.push("verdict: " + r.verdict + "   score: " + r.score + "/100   (pass " + r.counts.pass + ", warn " + r.counts.warn + ", fail " + r.counts.fail + ")");
  L.push("");
  if (r.dns.skipped) L.push("DNS: skipped");
  else {
    L.push("DNS:");
    L.push("  A:     " + (r.dns.A.join(", ") || "(none)"));
    L.push("  AAAA:  " + (r.dns.AAAA.join(", ") || "(none)"));
    L.push("  MX:    " + (r.dns.MX.map((m) => m.priority + " " + m.exchange).join(", ") || "(none)"));
    L.push("  NS:    " + (r.dns.NS.join(", ") || "(none)"));
    L.push("  SPF:   " + (r.spf.found ? r.spf.record + "  [policy " + r.spf.policy + ", lookups " + r.spf.lookupCount + "]" : "(none)"));
    L.push("  DMARC: " + (r.dmarc.found ? r.dmarc.record + "  [p=" + r.dmarc.policy + "]" : "(none)"));
  }
  if (r.tls.skipped) L.push("TLS: skipped");
  else if (!r.tls.ok) L.push("TLS: failed (" + r.tls.error + ")");
  else {
    const c = r.tls.certificate;
    L.push("TLS: " + r.tls.protocol + " " + (r.tls.cipher?.name ?? "") + (r.tls.authorized ? ", trusted" : ", untrusted"));
    L.push("  subject:  " + dn(c.subject));
    L.push("  issuer:   " + dn(c.issuer));
    L.push("  SAN:      " + (c.subjectaltname ?? "(none)"));
    L.push("  validity: " + c.valid_from + " to " + c.valid_to + " (" + c.daysRemaining + " days remaining)");
  }
  if (r.rdap.skipped) L.push("RDAP: skipped");
  else if (!r.rdap.ok) L.push("RDAP: unavailable (" + r.rdap.error + ")");
  else {
    L.push("RDAP:");
    L.push("  registrar:    " + (r.rdap.registrar ?? "(unknown)"));
    L.push("  registered:   " + (r.rdap.registration ?? "(unknown)"));
    L.push("  expires:      " + (r.rdap.expiration ?? "(unknown)"));
    L.push("  status:       " + (r.rdap.status.join(", ") || "(none)"));
    L.push("  nameservers:  " + (r.rdap.nameservers.join(", ") || "(none)"));
  }
  L.push("");
  L.push("Findings:");
  for (const f of r.findings) L.push("  [" + f.severity.toUpperCase().padEnd(4) + "] " + f.code + ": " + f.message);
  return L.join("\n");
}
