// oauth-prm-debugger core: RFC 9728 PRM, RFC 8414 / OIDC AS metadata, RFC 7591 DCR, scope alignment.
// Zero dependencies. Node 22 built-ins only.

export const VERSION = "1.0.0";
export const TOOL = "oauth-prm-debugger";

export const RULES = {
  "PRM-001": { title: "Unauthenticated request returns HTTP 401 with a Bearer challenge", severity: "error" },
  "PRM-002": { title: "WWW-Authenticate Bearer challenge advertises resource_metadata", severity: "warn" },
  "PRM-003": { title: "Protected Resource Metadata is discoverable and valid JSON", severity: "error" },
  "PRM-004": { title: "PRM structure: resource, authorization_servers, scopes_supported, bearer_methods_supported", severity: "error" },
  "PRM-005": { title: "PRM resource identifier exactly matches the requested resource URL", severity: "error" },
  "AS-001": { title: "Authorization server metadata is discoverable and valid JSON", severity: "error" },
  "AS-002": { title: "AS metadata issuer exactly matches the authorization_servers identifier", severity: "error" },
  "AS-003": { title: "code_challenge_methods_supported includes S256 (PKCE)", severity: "error" },
  "AS-004": { title: "authorization_endpoint, token_endpoint, and response_types_supported include code", severity: "error" },
  "DCR-001": { title: "registration_endpoint is advertised", severity: "error" },
  "DCR-002": { title: "registration_endpoint uses HTTPS (or loopback) and is reachable", severity: "error" },
  "SCOPE-001": { title: "Scopes demanded by the resource are listed in PRM scopes_supported", severity: "error" },
  "SCOPE-002": { title: "Scopes demanded by the resource are listed in AS scopes_supported", severity: "error" },
};

const MAX_BODY = 1024 * 1024;
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

// ---------- URL helpers ----------

export function isLoopback(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}

export function parseHttpUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:" ? u : null;
  } catch {
    return null;
  }
}

const stripSlash = (s) => s.replace(/\/+$/, "");

// Compare identifiers exactly, and classify near misses (trailing slash, case, default port).
export function classifyIdentifierMismatch(expected, actual) {
  if (expected === actual) return null;
  if (typeof actual !== "string") return "invalid";
  if (stripSlash(expected) === stripSlash(actual)) return "trailing-slash";
  const a = parseHttpUrl(expected);
  const b = parseHttpUrl(actual);
  if (a && b) {
    if (stripSlash(a.href) === stripSlash(b.href)) return "trailing-slash";
    const norm = (u) => stripSlash(u.href).toLowerCase();
    if (norm(a) === norm(b)) return "case";
  }
  return "different";
}

// RFC 8615 insertion: /.well-known/<name> goes between the authority and the path.
export function insertedWellKnown(identifier, name) {
  const u = parseHttpUrl(identifier);
  if (!u) return null;
  const path = u.pathname === "/" ? "" : stripSlash(u.pathname);
  return path ? `${u.origin}/.well-known/${name}${path}` : null;
}

export function rootWellKnown(identifier, name) {
  const u = parseHttpUrl(identifier);
  return u ? `${u.origin}/.well-known/${name}` : null;
}

export function appendedWellKnown(identifier, name) {
  const u = parseHttpUrl(identifier);
  if (!u) return null;
  const path = u.pathname === "/" ? "" : stripSlash(u.pathname);
  return path ? `${u.origin}${path}/.well-known/${name}` : null;
}

function uniq(list) {
  return [...new Set(list.filter(Boolean))];
}

export function prmCandidates(resourceUrl, resourceMetadata) {
  const out = [];
  if (resourceMetadata) out.push({ url: resourceMetadata, source: "resource_metadata" });
  const inserted = insertedWellKnown(resourceUrl, "oauth-protected-resource");
  if (inserted) out.push({ url: inserted, source: "path-aware" });
  const root = rootWellKnown(resourceUrl, "oauth-protected-resource");
  if (root) out.push({ url: root, source: "root" });
  const seen = new Set();
  return out.filter((c) => (seen.has(c.url) ? false : (seen.add(c.url), true)));
}

export function asCandidates(issuer) {
  const out = [];
  const push = (url, source) => url && out.push({ url, source });
  push(insertedWellKnown(issuer, "oauth-authorization-server"), "rfc8414-path-aware");
  push(rootWellKnown(issuer, "oauth-authorization-server"), "rfc8414-root");
  push(appendedWellKnown(issuer, "openid-configuration"), "oidc-path-appended");
  push(insertedWellKnown(issuer, "openid-configuration"), "oidc-path-aware");
  push(rootWellKnown(issuer, "openid-configuration"), "oidc-root");
  const seen = new Set();
  return out.filter((c) => (seen.has(c.url) ? false : (seen.add(c.url), true)));
}

// ---------- WWW-Authenticate parser ----------

const TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+/;

// Parses one or more challenges. Handles quoted strings with escapes, unquoted tokens,
// commas inside quoted values, and empty list elements.
export function parseWwwAuthenticate(header) {
  const challenges = [];
  if (typeof header !== "string" || header.trim() === "") return challenges;
  const s = header;
  let i = 0;
  const skipWs = () => { while (i < s.length && (s[i] === " " || s[i] === "\t")) i++; };
  const skipCommas = () => { for (;;) { skipWs(); if (s[i] === ",") { i++; continue; } break; } };
  const readToken = () => { const m = TOKEN_RE.exec(s.slice(i)); if (!m) return null; i += m[0].length; return m[0]; };
  const readQuoted = () => {
    i++; // opening quote
    let out = "";
    while (i < s.length) {
      const c = s[i++];
      if (c === "\\" && i < s.length) { out += s[i++]; continue; }
      if (c === '"') return out;
      out += c;
    }
    return out; // unterminated, take the rest
  };
  const readValue = () => {
    if (s[i] === '"') return readQuoted();
    let start = i;
    while (i < s.length && s[i] !== "," && s[i] !== " " && s[i] !== "\t") i++;
    return s.slice(start, i);
  };

  skipCommas();
  while (i < s.length) {
    const scheme = readToken();
    if (!scheme) { i++; continue; }
    const challenge = { scheme, params: {}, token68: null };
    challenges.push(challenge);
    skipWs();
    // token68 credentials (no '=' after optional spaces)
    if (i < s.length && s[i] !== ",") {
      const save = i;
      const t = readToken();
      let j = i;
      while (j < s.length && (s[j] === " " || s[j] === "\t")) j++;
      const isParam = t !== null && s[j] === "=";
      i = save;
      if (t !== null && !isParam) {
        let start = i;
        while (i < s.length && s[i] !== "," && s[i] !== " " && s[i] !== "\t") i++;
        challenge.token68 = s.slice(start, i);
        skipCommas();
        continue;
      }
    }
    for (;;) {
      skipCommas();
      if (i >= s.length) break;
      const save = i;
      const name = readToken();
      if (!name) { i++; continue; }
      skipWs();
      if (s[i] !== "=") {
        // A bare token here starts the next challenge.
        i = save;
        break;
      }
      i++;
      skipWs();
      challenge.params[name.toLowerCase()] = readValue();
    }
  }
  return challenges;
}

export function pickBearerChallenge(challenges) {
  return challenges.find((c) => c.scheme.toLowerCase() === "bearer") ?? null;
}

export function splitScopes(value) {
  if (typeof value !== "string") return [];
  return uniq(value.split(/\s+/).map((x) => x.trim()).filter(Boolean));
}

// ---------- HTTP transport (read-only) ----------

export function createHttpTransport({ timeoutMs = 10000 } = {}) {
  return {
    kind: "http",
    async request(method, url, { headers = {}, body } = {}) {
      let current = url;
      for (let hop = 0; hop <= 5; hop++) {
        let res;
        try {
          res = await fetch(current, {
            method,
            headers: { accept: "application/json, */*;q=0.1", "user-agent": `${TOOL}/${VERSION}`, ...headers },
            body,
            redirect: "manual",
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (err) {
          const cause = err?.cause?.code || err?.cause?.message || err?.name || String(err);
          return { url: current, status: 0, headers: {}, body: "", error: `${method} ${current} failed: ${cause}` };
        }
        const text = await res.text().catch(() => "");
        const h = {};
        for (const [k, v] of res.headers) h[k.toLowerCase()] = v;
        if (REDIRECT_CODES.has(res.status) && h.location && method === "GET") {
          current = new URL(h.location, current).href;
          continue;
        }
        return { url: current, status: res.status, headers: h, body: text.slice(0, MAX_BODY) };
      }
      return { url: current, status: 0, headers: {}, body: "", error: `too many redirects from ${url}` };
    },
  };
}

// Offline transport. Fixture shape:
// { "resource_url": "...", "responses": { "<url>": { "status": 401, "headers": {...}, "body": <object|string> },
//                                        "POST <url>": { ... } } }
export function createFixtureTransport(fixture) {
  if (!fixture || typeof fixture !== "object" || typeof fixture.responses !== "object" || fixture.responses === null) {
    throw new Error("fixture must be an object with a responses map");
  }
  const map = new Map();
  for (const [k, v] of Object.entries(fixture.responses)) map.set(k.trim(), v);
  return {
    kind: "fixture",
    async request(method, url) {
      const entry = map.get(`${method} ${url}`) ?? map.get(url);
      if (!entry) return { url, status: 404, headers: {}, body: "", fixtureMiss: true };
      const headers = {};
      for (const [k, v] of Object.entries(entry.headers ?? {})) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
      const body = entry.body === undefined || entry.body === null ? "" : typeof entry.body === "string" ? entry.body : JSON.stringify(entry.body);
      return { url, status: Number(entry.status ?? 200), headers, body, error: entry.error };
    },
  };
}

function parseJsonBody(res) {
  try {
    const v = JSON.parse(res.body);
    return v && typeof v === "object" && !Array.isArray(v) ? { ok: true, value: v } : { ok: false, error: "JSON value is not an object" };
  } catch (e) {
    return { ok: false, error: `invalid JSON: ${e.message}` };
  }
}

// ---------- Diagnostics ----------

function makeReport(resourceUrl, mode) {
  return {
    tool: TOOL,
    version: VERSION,
    mode,
    resource_url: resourceUrl,
    ok: false,
    exit_code: 1,
    summary: { pass: 0, warn: 0, fail: 0, skip: 0 },
    challenge: null,
    prm: null,
    authorization_servers: [],
    scopes: { demanded: [], expected: [], challenge: [], prm_supported: null, as_supported: {} },
    checks: [],
  };
}

function addCheck(report, id, status, message, remediation = null, details = undefined) {
  const c = { id, title: RULES[id].title, status, severity: status === "warn" ? "warn" : RULES[id].severity, message };
  if (remediation) c.remediation = remediation;
  if (details !== undefined) c.details = details;
  report.checks.push(c);
}

const isStringArray = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");

async function probeResource(transport, resourceUrl) {
  const get = await transport.request("GET", resourceUrl, { headers: { accept: "application/json, text/event-stream" } });
  if (get.error) return { res: get, method: "GET", attempts: [{ method: "GET", error: get.error }] };
  const attempts = [{ method: "GET", status: get.status }];
  if (get.status === 401 || get.headers["www-authenticate"]) return { res: get, method: "GET", attempts };
  const post = await transport.request("POST", resourceUrl, {
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: TOOL, version: VERSION } } }),
  });
  attempts.push(post.error ? { method: "POST", error: post.error } : { method: "POST", status: post.status });
  if (!post.error && (post.status === 401 || post.headers["www-authenticate"])) return { res: post, method: "POST", attempts };
  return { res: get, method: "GET", attempts };
}

async function findMetadata(transport, candidates) {
  const tried = [];
  for (const c of candidates) {
    const res = await transport.request("GET", c.url);
    if (res.error) { tried.push({ ...c, error: res.error }); continue; }
    if (res.status !== 200) { tried.push({ ...c, status: res.status }); continue; }
    const json = parseJsonBody(res);
    if (!json.ok) { tried.push({ ...c, status: res.status, error: json.error }); continue; }
    tried.push({ ...c, status: res.status, ok: true });
    return { found: { ...c, doc: json.value, finalUrl: res.url }, tried };
  }
  return { found: null, tried };
}

export async function diagnose({ resourceUrl, transport, expectedScopes = [], mode = "probe" }) {
  const report = makeReport(resourceUrl, mode);
  const resource = parseHttpUrl(resourceUrl);
  if (!resource) throw new Error(`resource URL must be an absolute http(s) URL: ${resourceUrl}`);

  // PRM-001 / PRM-002: unauthenticated probe and challenge parsing.
  const probe = await probeResource(transport, resourceUrl);
  if (probe.res.error && probe.attempts.every((a) => a.error)) {
    const e = new Error(`resource unreachable: ${probe.res.error}`);
    e.runtime = true;
    throw e;
  }
  const wwwAuth = probe.res.headers["www-authenticate"] ?? null;
  const challenges = parseWwwAuthenticate(wwwAuth);
  const bearer = pickBearerChallenge(challenges);
  const params = bearer ? bearer.params : {};
  report.challenge = {
    method: probe.method,
    status: probe.res.status,
    attempts: probe.attempts,
    www_authenticate: wwwAuth,
    scheme: bearer ? bearer.scheme : null,
    params: bearer ? params : null,
  };

  if (probe.res.status === 401 && bearer) {
    addCheck(report, "PRM-001", "pass", `${probe.method} ${resourceUrl} returned 401 with a Bearer challenge`);
  } else if (bearer) {
    addCheck(report, "PRM-001", "warn", `Bearer challenge present but status was ${probe.res.status}, expected 401`,
      "Return HTTP 401 (not " + probe.res.status + ") together with the WWW-Authenticate: Bearer challenge for unauthenticated requests.");
  } else {
    const why = probe.res.status === 401 ? "401 response has no Bearer WWW-Authenticate challenge" : `unauthenticated request returned ${probe.res.status} without a Bearer challenge`;
    addCheck(report, "PRM-001", "fail", why,
      'Respond to unauthenticated requests with HTTP 401 and a header such as: WWW-Authenticate: Bearer resource_metadata="<PRM URL>", scope="<scopes>"',
      { attempts: probe.attempts });
  }

  let resourceMetadata = null;
  if (bearer && typeof params.resource_metadata === "string" && params.resource_metadata !== "") {
    const metaUrl = parseHttpUrl(params.resource_metadata);
    if (metaUrl) {
      resourceMetadata = params.resource_metadata;
      addCheck(report, "PRM-002", "pass", `challenge advertises resource_metadata=${resourceMetadata}`, null, { params });
    } else {
      addCheck(report, "PRM-002", "fail", `resource_metadata is not an absolute http(s) URL: ${params.resource_metadata}`,
        "Set resource_metadata to the absolute HTTPS URL of the Protected Resource Metadata document.");
    }
  } else if (bearer) {
    addCheck(report, "PRM-002", "warn", "Bearer challenge does not include resource_metadata; falling back to well-known discovery",
      'Add resource_metadata="<PRM URL>" to the WWW-Authenticate: Bearer challenge (RFC 9728 section 5.1).');
  } else {
    addCheck(report, "PRM-002", "skip", "no Bearer challenge to inspect; falling back to well-known discovery");
  }

  // PRM-003: discovery.
  const candidates = prmCandidates(resourceUrl, resourceMetadata);
  const prmResult = await findMetadata(transport, candidates);
  let prm = null;
  if (!prmResult.found) {
    addCheck(report, "PRM-003", "fail", "no Protected Resource Metadata document found",
      `Serve RFC 9728 metadata at ${candidates.map((c) => c.url).join(" or ")} and point resource_metadata at it.`,
      { tried: prmResult.tried });
  } else {
    prm = prmResult.found.doc;
    const advertisedFailed = resourceMetadata && prmResult.found.url !== resourceMetadata;
    if (advertisedFailed) {
      addCheck(report, "PRM-003", "fail", `advertised resource_metadata ${resourceMetadata} did not return JSON metadata; found metadata at ${prmResult.found.url} instead`,
        `Serve the PRM document at the advertised URL ${resourceMetadata}, or update resource_metadata to ${prmResult.found.url}.`,
        { tried: prmResult.tried });
    } else {
      addCheck(report, "PRM-003", "pass", `PRM discovered at ${prmResult.found.url} (${prmResult.found.source})`, null, { tried: prmResult.tried });
    }
  }

  // PRM-004: structure.
  let authServers = [];
  if (prm) {
    const problems = [];
    const notes = [];
    if (typeof prm.resource !== "string" || prm.resource === "") problems.push("resource is missing or not a string");
    if (!isStringArray(prm.authorization_servers) || prm.authorization_servers.length === 0) problems.push("authorization_servers is missing, empty, or not an array of strings");
    else authServers = prm.authorization_servers;
    if (prm.scopes_supported === undefined) notes.push("scopes_supported is absent");
    else if (!isStringArray(prm.scopes_supported)) problems.push("scopes_supported is not an array of strings");
    if (prm.bearer_methods_supported === undefined) notes.push("bearer_methods_supported is absent (defaults to [\"header\"])");
    else if (!isStringArray(prm.bearer_methods_supported)) problems.push("bearer_methods_supported is not an array of strings");
    else if (!prm.bearer_methods_supported.includes("header")) notes.push("bearer_methods_supported does not include \"header\"");
    report.prm = {
      url: prmResult.found.url,
      source: prmResult.found.source,
      resource: prm.resource ?? null,
      authorization_servers: prm.authorization_servers ?? null,
      scopes_supported: prm.scopes_supported ?? null,
      bearer_methods_supported: prm.bearer_methods_supported ?? null,
    };
    if (problems.length) {
      addCheck(report, "PRM-004", "fail", problems.join("; "),
        'Publish PRM JSON with "resource" (string), "authorization_servers" (non-empty array of issuer URLs), "scopes_supported" (array of strings), and "bearer_methods_supported": ["header"].',
        { problems, notes });
    } else if (notes.length) {
      addCheck(report, "PRM-004", "warn", notes.join("; "), "Add the missing optional fields so clients can plan scope requests and token placement.", { notes });
    } else {
      addCheck(report, "PRM-004", "pass", "PRM contains resource, authorization_servers, scopes_supported, and bearer_methods_supported");
    }

    // PRM-005: resource identifier match.
    if (typeof prm.resource === "string") {
      const kind = classifyIdentifierMismatch(resourceUrl, prm.resource);
      if (kind === null) {
        addCheck(report, "PRM-005", "pass", `PRM resource ${prm.resource} exactly matches the requested resource URL`);
      } else if (kind === "trailing-slash") {
        addCheck(report, "PRM-005", "fail", `trailing-slash mismatch: requested ${resourceUrl} but PRM resource is ${prm.resource}`,
          `Set PRM "resource" to exactly ${resourceUrl}, and configure clients and tokens (aud) to use that same identifier. RFC 9728 and RFC 8707 compare resource identifiers as exact strings.`,
          { requested: resourceUrl, prm_resource: prm.resource, mismatch: kind });
      } else {
        addCheck(report, "PRM-005", "fail", `PRM resource ${prm.resource} does not match the requested resource URL ${resourceUrl} (${kind})`,
          `Set PRM "resource" to exactly ${resourceUrl}, or probe the canonical resource identifier the server intends to publish.`,
          { requested: resourceUrl, prm_resource: prm.resource, mismatch: kind });
      }
    } else {
      addCheck(report, "PRM-005", "skip", "PRM resource is missing, see PRM-004");
    }
  } else {
    addCheck(report, "PRM-004", "skip", "no PRM document");
    addCheck(report, "PRM-005", "skip", "no PRM document");
  }

  // AS metadata, DCR.
  const asScopeSets = {};
  for (const issuer of authServers) {
    const asEntry = { issuer, metadata_url: null, metadata_source: null, issuer_in_metadata: null, registration_endpoint: null, scopes_supported: null };
    report.authorization_servers.push(asEntry);
    if (!parseHttpUrl(issuer)) {
      addCheck(report, "AS-001", "fail", `authorization_servers entry is not an absolute http(s) URL: ${issuer}`, "List issuer identifiers as absolute HTTPS URLs.", { issuer });
      for (const id of ["AS-002", "AS-003", "AS-004", "DCR-001", "DCR-002"]) addCheck(report, id, "skip", `invalid issuer ${issuer}`);
      continue;
    }
    const asTried = await findMetadata(transport, asCandidates(issuer));
    if (!asTried.found) {
      addCheck(report, "AS-001", "fail", `no authorization server metadata found for ${issuer}`,
        `Serve RFC 8414 metadata at ${asCandidates(issuer).map((c) => c.url).join(" or ")}.`, { issuer, tried: asTried.tried });
      for (const id of ["AS-002", "AS-003", "AS-004", "DCR-001", "DCR-002"]) addCheck(report, id, "skip", `no AS metadata for ${issuer}`);
      continue;
    }
    const md = asTried.found.doc;
    asEntry.metadata_url = asTried.found.url;
    asEntry.metadata_source = asTried.found.source;
    asEntry.issuer_in_metadata = md.issuer ?? null;
    asEntry.registration_endpoint = md.registration_endpoint ?? null;
    asEntry.scopes_supported = md.scopes_supported ?? null;
    addCheck(report, "AS-001", "pass", `AS metadata for ${issuer} discovered at ${asTried.found.url} (${asTried.found.source})`, null, { issuer, tried: asTried.tried });

    // AS-002 issuer exact match.
    if (typeof md.issuer !== "string") {
      addCheck(report, "AS-002", "fail", `AS metadata for ${issuer} has no issuer string`, `Add "issuer": "${issuer}" to the metadata.`, { issuer });
    } else {
      const kind = classifyIdentifierMismatch(issuer, md.issuer);
      if (kind === null) addCheck(report, "AS-002", "pass", `issuer ${md.issuer} exactly matches`, null, { issuer });
      else if (kind === "trailing-slash") {
        addCheck(report, "AS-002", "fail", `trailing-slash issuer drift: authorization_servers lists ${issuer} but metadata issuer is ${md.issuer}`,
          `Make the PRM authorization_servers entry and the AS metadata "issuer" byte-identical: use ${issuer} in both, or ${md.issuer} in both. RFC 8414 section 3.3 requires an exact match.`,
          { issuer, metadata_issuer: md.issuer, mismatch: kind });
      } else {
        addCheck(report, "AS-002", "fail", `issuer mismatch: authorization_servers lists ${issuer} but metadata issuer is ${md.issuer} (${kind})`,
          `Make the PRM authorization_servers entry and the AS metadata "issuer" byte-identical.`,
          { issuer, metadata_issuer: md.issuer, mismatch: kind });
      }
    }

    // AS-003 PKCE S256.
    const pkce = md.code_challenge_methods_supported;
    if (isStringArray(pkce) && pkce.includes("S256")) addCheck(report, "AS-003", "pass", "code_challenge_methods_supported includes S256", null, { issuer });
    else addCheck(report, "AS-003", "fail",
      pkce === undefined ? "code_challenge_methods_supported is absent, so S256 support is not advertised" : `code_challenge_methods_supported is ${JSON.stringify(pkce)} and lacks S256`,
      'Enable PKCE with S256 on the authorization server and advertise "code_challenge_methods_supported": ["S256"]. OAuth 2.1 requires PKCE and MCP clients refuse servers that do not advertise S256.',
      { issuer });

    // AS-004 endpoints and response types.
    const issues = [];
    for (const f of ["authorization_endpoint", "token_endpoint"]) {
      if (typeof md[f] !== "string" || !parseHttpUrl(md[f])) issues.push(`${f} is missing or not an absolute http(s) URL`);
    }
    if (!isStringArray(md.response_types_supported)) issues.push("response_types_supported is missing or not an array of strings");
    else if (!md.response_types_supported.includes("code")) issues.push(`response_types_supported ${JSON.stringify(md.response_types_supported)} lacks "code"`);
    if (issues.length) addCheck(report, "AS-004", "fail", issues.join("; "),
      'Advertise absolute "authorization_endpoint" and "token_endpoint" URLs and include "code" in "response_types_supported".', { issuer, issues });
    else addCheck(report, "AS-004", "pass", "authorization_endpoint, token_endpoint present, response_types_supported includes code", null, { issuer });

    // DCR-001 / DCR-002.
    const reg = md.registration_endpoint;
    if (typeof reg !== "string" || reg === "") {
      addCheck(report, "DCR-001", "fail", `registration_endpoint is not advertised by ${issuer}`,
        "Enable RFC 7591 Dynamic Client Registration and advertise its URL as registration_endpoint, or provision client IDs (or CIMD) for clients that cannot register.", { issuer });
      addCheck(report, "DCR-002", "skip", "no registration_endpoint", null, { issuer });
    } else {
      addCheck(report, "DCR-001", "pass", `registration_endpoint advertised: ${reg}`, null, { issuer });
      const regUrl = parseHttpUrl(reg);
      if (!regUrl) {
        addCheck(report, "DCR-002", "fail", `registration_endpoint is not an absolute http(s) URL: ${reg}`, "Publish registration_endpoint as an absolute HTTPS URL.", { issuer });
      } else if (regUrl.protocol !== "https:" && !isLoopback(regUrl.hostname)) {
        addCheck(report, "DCR-002", "fail", `registration_endpoint ${reg} does not use HTTPS`, "Serve the registration endpoint over HTTPS.", { issuer });
      } else {
        const r = await transport.request("GET", reg);
        if (r.error) addCheck(report, "DCR-002", "fail", `registration_endpoint ${reg} is unreachable: ${r.error}`, "Make the registration endpoint reachable from the public internet.", { issuer });
        else if (r.status === 404 || r.status === 410 || r.status >= 500) addCheck(report, "DCR-002", "fail", `registration_endpoint ${reg} answered GET with HTTP ${r.status}`,
          "Route registration_endpoint to the live RFC 7591 handler.", { issuer, status: r.status });
        else addCheck(report, "DCR-002", "pass", `registration_endpoint ${reg} is reachable (GET returned HTTP ${r.status}; registration itself uses POST)`, null, { issuer, status: r.status });
      }
    }
    if (isStringArray(md.scopes_supported)) asScopeSets[issuer] = md.scopes_supported;
    else asScopeSets[issuer] = null;
  }
  if (authServers.length === 0) {
    for (const id of ["AS-001", "AS-002", "AS-003", "AS-004", "DCR-001", "DCR-002"]) addCheck(report, id, "skip", "no authorization_servers available from PRM");
  }

  // Scope alignment.
  const challengeScopes = bearer ? splitScopes(params.scope) : [];
  const demanded = uniq([...challengeScopes, ...expectedScopes]);
  report.scopes = {
    demanded,
    expected: expectedScopes,
    challenge: challengeScopes,
    prm_supported: prm && isStringArray(prm.scopes_supported) ? prm.scopes_supported : null,
    as_supported: asScopeSets,
  };
  if (demanded.length === 0) {
    addCheck(report, "SCOPE-001", "skip", "no scopes demanded by the challenge or --expected-scopes");
    addCheck(report, "SCOPE-002", "skip", "no scopes demanded by the challenge or --expected-scopes");
  } else {
    if (!prm) addCheck(report, "SCOPE-001", "skip", "no PRM document");
    else if (!isStringArray(prm.scopes_supported)) {
      addCheck(report, "SCOPE-001", "warn", `PRM has no scopes_supported; cannot confirm demanded scopes ${demanded.join(" ")}`,
        `Add "scopes_supported": ${JSON.stringify(demanded)} to the PRM document.`);
    } else {
      const missing = demanded.filter((s) => !prm.scopes_supported.includes(s));
      if (missing.length) addCheck(report, "SCOPE-001", "fail", `PRM scopes_supported is missing demanded scope(s): ${missing.join(" ")}`,
        `Add ${missing.map((s) => `"${s}"`).join(", ")} to PRM scopes_supported, or stop requesting them in the WWW-Authenticate scope parameter.`,
        { missing, demanded, supported: prm.scopes_supported });
      else addCheck(report, "SCOPE-001", "pass", `PRM scopes_supported covers demanded scopes ${demanded.join(" ")}`);
    }
    const issuers = Object.keys(asScopeSets);
    if (issuers.length === 0) addCheck(report, "SCOPE-002", "skip", "no AS metadata available");
    for (const issuer of issuers) {
      const supported = asScopeSets[issuer];
      if (supported === null) {
        addCheck(report, "SCOPE-002", "warn", `AS ${issuer} has no scopes_supported; cannot confirm demanded scopes ${demanded.join(" ")}`,
          `Add "scopes_supported" listing ${demanded.join(" ")} to the AS metadata.`, { issuer });
        continue;
      }
      const missing = demanded.filter((s) => !supported.includes(s));
      if (missing.length) addCheck(report, "SCOPE-002", "fail", `AS ${issuer} scopes_supported is missing demanded scope(s): ${missing.join(" ")}`,
        `Register and advertise ${missing.map((s) => `"${s}"`).join(", ")} in the AS scopes_supported, or change the resource to demand only supported scopes.`,
        { issuer, missing, demanded, supported });
      else addCheck(report, "SCOPE-002", "pass", `AS ${issuer} scopes_supported covers demanded scopes ${demanded.join(" ")}`, null, { issuer });
    }
  }

  for (const c of report.checks) report.summary[c.status]++;
  report.ok = report.summary.fail === 0;
  report.exit_code = report.ok ? 0 : 1;
  return report;
}

export function formatText(report) {
  const lines = [];
  lines.push(`${TOOL} ${VERSION}  mode=${report.mode}`);
  lines.push(`resource: ${report.resource_url}`);
  if (report.challenge) {
    lines.push(`challenge: ${report.challenge.method} -> HTTP ${report.challenge.status}${report.challenge.www_authenticate ? "  " + report.challenge.www_authenticate : ""}`);
  }
  if (report.prm) lines.push(`prm: ${report.prm.url}  resource=${report.prm.resource}`);
  for (const a of report.authorization_servers) lines.push(`as: ${a.issuer}  metadata=${a.metadata_url ?? "not found"}`);
  lines.push("");
  const tag = { pass: "PASS", warn: "WARN", fail: "FAIL", skip: "SKIP" };
  for (const c of report.checks) {
    lines.push(`[${tag[c.status]}] ${c.id}  ${c.message}`);
    if (c.remediation && c.status !== "pass") lines.push(`       fix: ${c.remediation}`);
  }
  const s = report.summary;
  lines.push("");
  lines.push(`result: ${report.ok ? "PASS" : "FAIL"}  (${s.pass} pass, ${s.warn} warn, ${s.fail} fail, ${s.skip} skip)  exit=${report.exit_code}`);
  return lines.join("\n");
}
