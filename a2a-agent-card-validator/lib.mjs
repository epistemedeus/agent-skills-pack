// a2a-agent-card-validator core library. Node 22 built-ins only.
// Validates an A2A v0.3 Agent Card from a live URL, a domain origin
// (/.well-known/agent-card.json), or a local JSON file. Read-only: the fetch
// carries X-Pilot-QA: 1 and sends no credentials.

import { readFile, stat } from "node:fs/promises";

export const VERSION = "0.9.0";
export const TOOL = "a2a-agent-card-validator";
export const WELL_KNOWN_PATH = "/.well-known/agent-card.json";
export const LEGACY_PATH = "/.well-known/agent.json";

export class UsageError extends Error {}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v) => typeof v === "string" && v.trim() !== "";
const show = (v) => (v === undefined ? "missing" : JSON.stringify(v));
const isStrArray = (v) => Array.isArray(v) && v.every(isStr);

export const REQUIRED_FIELDS = Object.freeze([
  "name", "description", "url", "version", "protocolVersion", "capabilities",
  "defaultInputModes", "defaultOutputModes", "skills",
]);
const KNOWN_TRANSPORTS = ["JSONRPC", "GRPC", "HTTP+JSON"];
const SCHEME_TYPES = ["apiKey", "http", "oauth2", "openIdConnect", "mutualTLS"];

// ---------- I/O ----------

export function validateUrl(url) {
  let u;
  try { u = new URL(url); } catch { throw new UsageError("invalid url: " + url); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    throw new UsageError("url must use https (http is accepted for localhost only): " + url);
  }
  return u;
}

async function fetchCard(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: "GET", redirect: "follow", signal: ctrl.signal,
      headers: { accept: "application/json", "user-agent": TOOL + "/" + VERSION, "x-pilot-qa": "1" },
    });
    const text = await res.text();
    return { status: res.status, contentType: res.headers.get("content-type") || "", text, finalUrl: res.url || url, elapsedMs: Date.now() - started, error: null };
  } catch (e) {
    const reason = e.name === "AbortError" ? "timeout after " + timeoutMs + " ms" : (e.cause?.code || e.message);
    return { status: 0, contentType: "", text: "", finalUrl: url, elapsedMs: Date.now() - started, error: "request failed: " + reason };
  } finally {
    clearTimeout(timer);
  }
}

// Loads the card from a URL or file. Returns { source, kind, requestedUrl, fetchedUrl, status, contentType, card, loadFindings }.
export async function loadCard(target, { timeoutMs = 15000 } = {}) {
  const loadFindings = [];
  if (/^https?:\/\//i.test(target)) {
    const u = validateUrl(target);
    const isOrigin = u.pathname === "/" || u.pathname === "";
    let url = isOrigin ? u.origin + WELL_KNOWN_PATH : u.toString();
    let res = await fetchCard(url, timeoutMs);
    if (isOrigin && res.status === 404) {
      const legacy = await fetchCard(u.origin + LEGACY_PATH, timeoutMs);
      if (legacy.status === 200) {
        loadFindings.push({ id: "card-location", path: "$", status: "warn", message: WELL_KNOWN_PATH + " returned HTTP 404; the card was read from the legacy " + LEGACY_PATH });
        url = u.origin + LEGACY_PATH;
        res = legacy;
      }
    }
    const base = { source: target, kind: "url", requestedUrl: url, fetchedUrl: res.finalUrl, status: res.status, contentType: res.contentType, loadFindings };
    if (res.error) {
      loadFindings.push({ id: "card-fetch", path: "$", status: "fail", message: "GET " + url + ": " + res.error });
      return { ...base, card: undefined };
    }
    if (res.status !== 200) {
      loadFindings.push({ id: "card-fetch", path: "$", status: "fail", message: "GET " + url + " returned HTTP " + res.status });
      return { ...base, card: undefined };
    }
    loadFindings.push({ id: "card-fetch", path: "$", status: "pass", message: "GET " + url + " returned HTTP 200 in " + res.elapsedMs + " ms" });
    if (!/json/i.test(res.contentType)) loadFindings.push({ id: "card-content-type", path: "$", status: "warn", message: "Content-Type " + show(res.contentType) + " is not application/json" });
    try { return { ...base, card: JSON.parse(res.text) }; } catch (e) {
      loadFindings.push({ id: "card-json", path: "$", status: "fail", message: "response body is not valid JSON: " + e.message });
      return { ...base, card: undefined };
    }
  }
  let st;
  try { st = await stat(target); } catch { throw new UsageError("target is neither an http(s) URL nor an existing file: " + target); }
  if (!st.isFile()) throw new UsageError("target is not a file: " + target);
  const text = await readFile(target, "utf8");
  const base = { source: target, kind: "file", requestedUrl: null, fetchedUrl: null, status: null, contentType: null, loadFindings };
  try { return { ...base, card: JSON.parse(text) }; } catch (e) {
    loadFindings.push({ id: "card-json", path: "$", status: "fail", message: "file is not valid JSON: " + e.message });
    return { ...base, card: undefined };
  }
}

// ---------- validation ----------

function urlCheck(value, { allowLocalHttp = true } = {}) {
  if (!isStr(value)) return "is missing or not a string";
  let u;
  try { u = new URL(value); } catch { return JSON.stringify(value) + " is not an absolute URL"; }
  if (u.protocol === "https:") return null;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (allowLocalHttp && u.protocol === "http:" && local) return null;
  return JSON.stringify(value) + " does not use https";
}

export function findDashes(value, path = "$", out = []) {
  if (typeof value === "string") {
    const hits = [];
    if (value.includes("\u2014")) hits.push("em dash U+2014");
    if (value.includes("\u2013")) hits.push("en dash U+2013");
    if (hits.length) out.push({ path, kinds: hits });
  } else if (Array.isArray(value)) value.forEach((v, i) => findDashes(v, path + "[" + i + "]", out));
  else if (isObj(value)) for (const [k, v] of Object.entries(value)) findDashes(v, path + "." + k, out);
  return out;
}

function validateScheme(name, s, add) {
  const p = "$.securitySchemes." + name;
  if (!isObj(s)) { add("security-scheme", p, "fail", "security scheme " + name + " is not an object"); return; }
  if (!SCHEME_TYPES.includes(s.type)) { add("security-scheme", p + ".type", "fail", "security scheme " + name + " type " + show(s.type) + " is not one of " + SCHEME_TYPES.join(", ")); return; }
  const problems = [];
  if (s.type === "apiKey") {
    if (!isStr(s.name)) problems.push("name is missing");
    if (!["query", "header", "cookie"].includes(s.in)) problems.push("in " + show(s.in) + " is not query, header, or cookie");
  } else if (s.type === "http") {
    if (!isStr(s.scheme)) problems.push("scheme is missing");
  } else if (s.type === "oauth2") {
    if (!isObj(s.flows) || Object.keys(s.flows).length === 0) problems.push("flows is missing or empty");
    else {
      for (const [flow, f] of Object.entries(s.flows)) {
        if (!["authorizationCode", "clientCredentials", "implicit", "password"].includes(flow)) problems.push("flow " + flow + " is not an OAuth 2.0 flow name");
        if (!isObj(f)) { problems.push("flow " + flow + " is not an object"); continue; }
        if (!isObj(f.scopes)) problems.push("flow " + flow + " scopes is missing");
        if (["authorizationCode", "implicit"].includes(flow)) { const e = urlCheck(f.authorizationUrl); if (e) problems.push("flow " + flow + " authorizationUrl " + e); }
        if (["authorizationCode", "clientCredentials", "password"].includes(flow)) { const e = urlCheck(f.tokenUrl); if (e) problems.push("flow " + flow + " tokenUrl " + e); }
      }
    }
    if (s.oauth2MetadataUrl !== undefined) { const e = urlCheck(s.oauth2MetadataUrl); if (e) problems.push("oauth2MetadataUrl " + e); }
  } else if (s.type === "openIdConnect") {
    const e = urlCheck(s.openIdConnectUrl);
    if (e) problems.push("openIdConnectUrl " + e);
  }
  add("security-scheme", p, problems.length ? "fail" : "pass", problems.length ? "security scheme " + name + " (" + s.type + "): " + problems.join("; ") : "security scheme " + name + " (" + s.type + ") is well formed");
}

function validateSecurityList(list, path, declared, add) {
  if (!Array.isArray(list)) { add("security-requirements", path, "fail", path + " must be an array of security requirement objects"); return; }
  const problems = [];
  list.forEach((req, i) => {
    if (!isObj(req)) { problems.push(path + "[" + i + "] is not an object"); return; }
    for (const [name, scopes] of Object.entries(req)) {
      if (declared && !declared.has(name)) problems.push(path + "[" + i + "] references undeclared scheme " + JSON.stringify(name));
      if (!Array.isArray(scopes) || !scopes.every((x) => typeof x === "string")) problems.push(path + "[" + i + "]." + name + " must be an array of scope strings");
    }
  });
  if (!declared && list.length) problems.push(path + " lists requirements but securitySchemes is missing");
  add("security-requirements", path, problems.length ? "fail" : "pass", problems.length ? problems.join("; ") : path + " references only declared security schemes");
}

export function validateCard(card, { strict = false } = {}) {
  const findings = [];
  const add = (id, path, status, message) => findings.push({ id, path, status, message });

  if (!isObj(card)) {
    add("card-object", "$", "fail", "Agent Card must be a JSON object");
    return finish(findings, strict, card);
  }

  // Required fields.
  const missing = [];
  for (const f of REQUIRED_FIELDS) if (card[f] === undefined) missing.push(f);
  add("required-fields", "$", missing.length ? "fail" : "pass", missing.length ? "missing required field(s): " + missing.join(", ") : "all required fields present: " + REQUIRED_FIELDS.join(", "));

  for (const f of ["name", "description", "version"]) {
    if (card[f] !== undefined && !isStr(card[f])) add("field-type", "$." + f, "fail", f + " must be a non-empty string, got " + show(card[f]));
  }
  if (isStr(card.version) && !/^\d+(\.\d+)*([-+][0-9A-Za-z.-]+)?$/.test(card.version.trim())) add("agent-version", "$.version", "warn", "version " + JSON.stringify(card.version) + " is not a dotted version such as 1.0.0");

  // protocolVersion.
  if (card.protocolVersion !== undefined) {
    if (!isStr(card.protocolVersion)) add("protocol-version", "$.protocolVersion", "fail", "protocolVersion must be a string, got " + show(card.protocolVersion));
    else if (/^0\.3(\.\d+)?$/.test(card.protocolVersion.trim())) add("protocol-version", "$.protocolVersion", "pass", "protocolVersion " + card.protocolVersion + " is A2A v0.3");
    else add("protocol-version", "$.protocolVersion", "warn", "protocolVersion " + JSON.stringify(card.protocolVersion) + " is not 0.3.x");
  }

  // URLs.
  if (card.url !== undefined) {
    const e = urlCheck(card.url);
    add("endpoint-url", "$.url", e ? "fail" : "pass", e ? "url " + e : "url " + card.url + " is an absolute HTTPS endpoint");
  }
  for (const f of ["documentationUrl", "iconUrl"]) {
    if (card[f] !== undefined) { const e = urlCheck(card[f]); add("optional-url", "$." + f, e ? "fail" : "pass", e ? f + " " + e : f + " is https"); }
  }
  if (card.preferredTransport !== undefined) {
    if (!isStr(card.preferredTransport)) add("transport", "$.preferredTransport", "fail", "preferredTransport must be a string");
    else if (!KNOWN_TRANSPORTS.includes(card.preferredTransport)) add("transport", "$.preferredTransport", "warn", "preferredTransport " + JSON.stringify(card.preferredTransport) + " is not one of " + KNOWN_TRANSPORTS.join(", "));
    else add("transport", "$.preferredTransport", "pass", "preferredTransport " + card.preferredTransport);
  }
  if (card.additionalInterfaces !== undefined) {
    if (!Array.isArray(card.additionalInterfaces)) add("interfaces", "$.additionalInterfaces", "fail", "additionalInterfaces must be an array");
    else {
      const problems = [];
      card.additionalInterfaces.forEach((it, i) => {
        if (!isObj(it)) { problems.push("additionalInterfaces[" + i + "] is not an object"); return; }
        const e = urlCheck(it.url);
        if (e) problems.push("additionalInterfaces[" + i + "].url " + e);
        if (!isStr(it.transport)) problems.push("additionalInterfaces[" + i + "].transport is missing");
      });
      add("interfaces", "$.additionalInterfaces", problems.length ? "fail" : "pass", problems.length ? problems.join("; ") : card.additionalInterfaces.length + " additional interface(s) well formed");
    }
  }

  // capabilities.
  if (card.capabilities !== undefined) {
    if (!isObj(card.capabilities)) add("capabilities", "$.capabilities", "fail", "capabilities must be an object");
    else {
      const problems = [];
      for (const f of ["streaming", "pushNotifications", "stateTransitionHistory"]) {
        if (card.capabilities[f] !== undefined && typeof card.capabilities[f] !== "boolean") problems.push("capabilities." + f + " must be a boolean");
      }
      if (card.capabilities.extensions !== undefined) {
        if (!Array.isArray(card.capabilities.extensions)) problems.push("capabilities.extensions must be an array");
        else card.capabilities.extensions.forEach((x, i) => { if (!isObj(x) || !isStr(x.uri)) problems.push("capabilities.extensions[" + i + "] needs a uri string"); });
      }
      add("capabilities", "$.capabilities", problems.length ? "fail" : "pass", problems.length ? problems.join("; ") : "capabilities object is well formed");
    }
  }

  // modes.
  for (const f of ["defaultInputModes", "defaultOutputModes"]) {
    if (card[f] === undefined) continue;
    if (!isStrArray(card[f]) || card[f].length === 0) { add("modes", "$." + f, "fail", f + " must be a non-empty array of MIME type strings"); continue; }
    const odd = card[f].filter((m) => !/^[\w.+-]+\/[\w.+*-]+$/.test(m));
    add("modes", "$." + f, odd.length ? "warn" : "pass", odd.length ? f + " has value(s) that are not MIME types: " + odd.join(", ") : f + ": " + card[f].join(", "));
  }

  // provider.
  if (card.provider !== undefined) {
    if (!isObj(card.provider)) add("provider", "$.provider", "fail", "provider must be an object");
    else {
      const problems = [];
      if (!isStr(card.provider.organization)) problems.push("provider.organization is missing or empty");
      const e = urlCheck(card.provider.url);
      if (e) problems.push("provider.url " + e);
      add("provider", "$.provider", problems.length ? "fail" : "pass", problems.length ? problems.join("; ") : "provider " + card.provider.organization + " (" + card.provider.url + ")");
    }
  }

  // security.
  let declared = null;
  if (card.securitySchemes !== undefined) {
    if (!isObj(card.securitySchemes)) add("security-schemes", "$.securitySchemes", "fail", "securitySchemes must be an object keyed by scheme name");
    else {
      declared = new Set(Object.keys(card.securitySchemes));
      for (const [name, s] of Object.entries(card.securitySchemes)) validateScheme(name, s, add);
    }
  }
  if (card.security !== undefined) validateSecurityList(card.security, "$.security", declared, add);
  if (declared && declared.size && card.security === undefined) {
    add("security-consistency", "$.security", "warn", "securitySchemes declares " + [...declared].join(", ") + " but card-level security does not reference them");
  }
  if (card.authentication !== undefined) {
    const a = card.authentication;
    const schemes = Array.isArray(a) ? a : isObj(a) && Array.isArray(a.schemes) ? a.schemes : null;
    if (schemes === null) add("authentication", "$.authentication", "warn", "legacy authentication field is neither an array nor an object with schemes[]");
    else {
      const names = schemes.map((s) => (typeof s === "string" ? s : isObj(s) ? s.scheme ?? s.type ?? s.name : null)).filter(isStr);
      const undeclared = declared ? names.filter((n) => ![...declared].some((d) => d.toLowerCase() === n.toLowerCase()) && !(isObj(card.securitySchemes) && Object.values(card.securitySchemes).some((s) => isObj(s) && [s.scheme, s.type].some((x) => typeof x === "string" && x.toLowerCase() === n.toLowerCase())))) : names;
      if (declared && undeclared.length === 0) add("authentication", "$.authentication", "warn", "legacy authentication field duplicates securitySchemes (" + names.join(", ") + "); A2A v0.3 clients read securitySchemes");
      else add("authentication", "$.authentication", "warn", "legacy authentication field lists " + (names.join(", ") || "no named schemes") + " that securitySchemes does not declare");
    }
  }
  if (card.supportsAuthenticatedExtendedCard !== undefined && typeof card.supportsAuthenticatedExtendedCard !== "boolean") {
    add("field-type", "$.supportsAuthenticatedExtendedCard", "fail", "supportsAuthenticatedExtendedCard must be a boolean");
  }

  // signatures.
  if (card.signatures !== undefined) {
    if (!Array.isArray(card.signatures)) add("signatures", "$.signatures", "fail", "signatures must be an array");
    else {
      const b64u = /^[A-Za-z0-9_-]+={0,2}$/;
      const problems = [];
      card.signatures.forEach((s, i) => {
        if (!isObj(s)) { problems.push("signatures[" + i + "] is not an object"); return; }
        if (!isStr(s.protected) || !b64u.test(s.protected)) problems.push("signatures[" + i + "].protected is not base64url");
        if (!isStr(s.signature) || !b64u.test(s.signature)) problems.push("signatures[" + i + "].signature is not base64url");
      });
      add("signatures", "$.signatures", problems.length ? "fail" : "pass", problems.length ? problems.join("; ") : card.signatures.length + " JWS signature(s) well formed");
    }
  }

  // skills.
  if (card.skills !== undefined) {
    if (!Array.isArray(card.skills)) add("skills", "$.skills", "fail", "skills must be an array");
    else if (card.skills.length === 0) add("skills", "$.skills", "fail", "skills is empty; list at least one skill");
    else {
      add("skills", "$.skills", "pass", card.skills.length + " skill(s) listed");
      const ids = new Map();
      card.skills.forEach((sk, i) => {
        const p = "$.skills[" + i + "]";
        if (!isObj(sk)) { add("skill-structure", p, "fail", p + " is not an object"); return; }
        const problems = [];
        const warns = [];
        for (const f of ["id", "name", "description"]) if (!isStr(sk[f])) problems.push(f + " is missing or empty");
        if (sk.tags === undefined) problems.push("tags is missing");
        else if (!isStrArray(sk.tags) || sk.tags.length === 0) problems.push("tags must be a non-empty array of strings");
        if (sk.examples === undefined) warns.push("examples is missing");
        else if (!isStrArray(sk.examples) || sk.examples.length === 0) problems.push("examples must be a non-empty array of strings");
        for (const f of ["inputModes", "outputModes"]) if (sk[f] !== undefined && !isStrArray(sk[f])) problems.push(f + " must be an array of MIME type strings");
        if (sk.security !== undefined) {
          validateSecurityList(sk.security, p + ".security", declared, add);
        }
        if (isStr(sk.id)) {
          if (ids.has(sk.id)) problems.push("id " + JSON.stringify(sk.id) + " duplicates skills[" + ids.get(sk.id) + "]");
          else ids.set(sk.id, i);
        }
        const label = isStr(sk.id) ? "skill " + sk.id : p;
        if (problems.length) add("skill-structure", p, "fail", label + ": " + problems.concat(warns).join("; "));
        else if (warns.length) add("skill-structure", p, "warn", label + ": " + warns.join("; "));
        else add("skill-structure", p, "pass", label + ": id, name, description, tags, and examples present");
      });
    }
  }

  // copy hygiene.
  const dashes = findDashes(card);
  if (dashes.length) {
    for (const d of dashes) add("copy-hygiene", d.path, "warn", d.path + " contains " + d.kinds.join(" and ") + "; use a comma, colon, or hyphen");
  } else add("copy-hygiene", "$", "pass", "no em dashes or en dashes in card strings");

  return finish(findings, strict, card);
}

function finish(findings, strict, card) {
  if (strict) for (const f of findings) if (f.status === "warn") { f.status = "fail"; f.escalatedFromWarn = true; }
  const counts = {
    pass: findings.filter((f) => f.status === "pass").length,
    warn: findings.filter((f) => f.status === "warn").length,
    fail: findings.filter((f) => f.status === "fail").length,
  };
  const total = findings.length;
  const score = total ? Math.round(((counts.pass + counts.warn / 2) / total) * 100) : 0;
  const skills = isObj(card) && Array.isArray(card.skills) ? card.skills : [];
  return {
    findings, counts, score,
    verdict: counts.fail ? "FAIL" : "PASS",
    card: isObj(card) ? {
      name: card.name ?? null, version: card.version ?? null, protocolVersion: card.protocolVersion ?? null,
      url: card.url ?? null, skillCount: skills.length, skillIds: skills.filter(isObj).map((s) => s.id ?? null),
    } : null,
  };
}

export async function validateTarget(target, { timeoutMs = 15000, strict = false } = {}) {
  const loaded = await loadCard(target, { timeoutMs });
  const v = loaded.card === undefined && loaded.loadFindings.some((f) => f.status === "fail")
    ? { findings: [], counts: { pass: 0, warn: 0, fail: 0 }, score: 0, verdict: "FAIL", card: null }
    : validateCard(loaded.card, { strict: false });
  let findings = [...loaded.loadFindings, ...v.findings];
  if (strict) findings = findings.map((f) => (f.status === "warn" ? { ...f, status: "fail", escalatedFromWarn: true } : f));
  const counts = {
    pass: findings.filter((f) => f.status === "pass").length,
    warn: findings.filter((f) => f.status === "warn").length,
    fail: findings.filter((f) => f.status === "fail").length,
  };
  const score = findings.length ? Math.round(((counts.pass + counts.warn / 2) / findings.length) * 100) : 0;
  return {
    tool: TOOL, version: VERSION, target, source: loaded.kind, requestedUrl: loaded.requestedUrl, httpStatus: loaded.status,
    contentType: loaded.contentType, strict, readOnly: true, card: v.card, score, counts, findings,
    verdict: counts.fail ? "FAIL" : "PASS", exitCode: counts.fail ? 1 : 0,
  };
}

export function formatText(r) {
  const lines = [];
  lines.push(TOOL + " " + VERSION + ": " + r.verdict + "  score " + r.score + "/100  (" + r.counts.pass + " pass, " + r.counts.warn + " warn, " + r.counts.fail + " fail)" + (r.strict ? "  strict" : ""));
  lines.push("target: " + r.target + (r.requestedUrl && r.requestedUrl !== r.target ? "  fetched: " + r.requestedUrl : ""));
  if (r.card) lines.push("agent: " + (r.card.name ?? "?") + "  version: " + (r.card.version ?? "?") + "  protocol: " + (r.card.protocolVersion ?? "?") + "  skills: " + r.card.skillCount);
  for (const f of r.findings) {
    lines.push("  [" + f.status.toUpperCase() + "]" + (f.status === "pass" ? "  " : " ") + f.id.padEnd(24) + f.message + (f.escalatedFromWarn ? " (warning raised to failure by --strict)" : ""));
  }
  return lines.join("\n");
}
