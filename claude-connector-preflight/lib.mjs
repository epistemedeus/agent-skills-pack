// claude-connector-preflight core library. Zero dependencies, Node 22 built-ins only.
// Checks OAuth 2.1 discovery (RFC 9728 PRM, RFC 8414 / OIDC AS metadata, RFC 7591 DCR),
// the Streamable HTTP MCP lifecycle, and Claude tool metadata in one read-only preflight.
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";

export const VERSION = "1.0.0";
export const TOOL = "claude-connector-preflight";
export const DEFAULT_TIMEOUT_MS = 10000;

const PROTOCOL_VERSION = "2025-06-18";
const PROTOCOL_VERSION_RE = /^\d{4}-\d{2}-\d{2}$/;
const ANNOTATION_KEYS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];
const SESSION_ID_RE = /^[\x21-\x7E]+$/;
const MAX_BODY = 2 * 1024 * 1024;

export const RULES = {
  "CC-HTTPS": { stage: "transport", title: "Endpoint and OAuth URLs use HTTPS, or local HTTP on loopback" },
  "CC-OAUTH-401": { stage: "oauth", title: "Protected endpoints answer 401 with WWW-Authenticate Bearer and resource_metadata" },
  "CC-PRM": { stage: "oauth", title: "RFC 9728 Protected Resource Metadata is discoverable with resource and authorization_servers" },
  "CC-PRM-SLASH": { stage: "oauth", title: "PRM resource exactly matches the connector URL, with no trailing-slash drift" },
  "CC-AS": { stage: "oauth", title: "RFC 8414 or OIDC authorization server metadata is discoverable and issuer matches exactly" },
  "CC-AS-PKCE": { stage: "oauth", title: "code_challenge_methods_supported includes S256" },
  "CC-DCR": { stage: "oauth", title: "registration_endpoint (Dynamic Client Registration) is advertised over HTTPS" },
  "CC-INIT": { stage: "lifecycle", title: "initialize returns HTTP 2xx with protocolVersion and serverInfo" },
  "CC-SESSION": { stage: "lifecycle", title: "Mcp-Session-Id, when issued, is visible ASCII and accepted on later requests" },
  "CC-NOTIF": { stage: "lifecycle", title: "notifications/initialized is accepted" },
  "CC-TOOLS": { stage: "lifecycle", title: "tools/list returns a tools array over JSON or SSE" },
  "CC-DELETE": { stage: "lifecycle", title: "DELETE session teardown answers 200, 204, or 405" },
  "CC-TITLE": { stage: "tools", title: "Every tool has a non-empty title and description" },
  "CC-ANNOT": { stage: "tools", title: "Every tool declares boolean readOnlyHint, destructiveHint, idempotentHint, and openWorldHint" },
  "CC-SCHEMA": { stage: "tools", title: "Every inputSchema has type object and additionalProperties false" },
};

const STAGES = ["transport", "oauth", "lifecycle", "tools"];

export class UsageError extends Error {}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const nonEmptyString = (v) => typeof v === "string" && v.trim().length > 0;
const isStringArray = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");
const toolName = (t, i) => (isObject(t) && nonEmptyString(t.name) ? t.name : "#" + i);
const stripSlash = (s) => String(s).replace(/\/+$/, "");

export function isLoopback(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}

function parseHttpUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:" ? u : null;
  } catch {
    return null;
  }
}

function secureUrl(value) {
  const u = parseHttpUrl(value);
  return !!u && (u.protocol === "https:" || isLoopback(u.hostname));
}

function classifyMismatch(expected, actual) {
  if (expected === actual) return null;
  if (typeof actual !== "string") return "invalid";
  if (stripSlash(expected) === stripSlash(actual)) return "trailing-slash";
  const a = parseHttpUrl(expected);
  const b = parseHttpUrl(actual);
  if (a && b && stripSlash(a.href) === stripSlash(b.href)) return "trailing-slash";
  return "different";
}

// RFC 8615 insertion: /.well-known/<name> goes between the authority and the path.
function insertedWellKnown(identifier, name) {
  const u = parseHttpUrl(identifier);
  if (!u) return null;
  const path = u.pathname === "/" ? "" : stripSlash(u.pathname);
  return path ? u.origin + "/.well-known/" + name + path : null;
}
function rootWellKnown(identifier, name) {
  const u = parseHttpUrl(identifier);
  return u ? u.origin + "/.well-known/" + name : null;
}
function appendedWellKnown(identifier, name) {
  const u = parseHttpUrl(identifier);
  if (!u) return null;
  const path = u.pathname === "/" ? "" : stripSlash(u.pathname);
  return path ? u.origin + path + "/.well-known/" + name : null;
}
const uniq = (list) => [...new Set(list.filter(Boolean))];

export function prmCandidates(resourceUrl, resourceMetadata) {
  return uniq([resourceMetadata, insertedWellKnown(resourceUrl, "oauth-protected-resource"), rootWellKnown(resourceUrl, "oauth-protected-resource")]);
}

export function asCandidates(issuer) {
  return uniq([
    insertedWellKnown(issuer, "oauth-authorization-server"),
    rootWellKnown(issuer, "oauth-authorization-server"),
    appendedWellKnown(issuer, "openid-configuration"),
    insertedWellKnown(issuer, "openid-configuration"),
    rootWellKnown(issuer, "openid-configuration"),
  ]);
}

// ---------- WWW-Authenticate ----------

export function parseResourceMetadata(header) {
  if (typeof header !== "string") return null;
  const m = /(?:^|[\s,])resource_metadata\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/i.exec(header);
  if (!m) return null;
  return m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2];
}

export function hasBearerChallenge(header) {
  return typeof header === "string" && /(^|[\s,])bearer(\s|$)/i.test(header);
}

// ---------- body decoding ----------

export function parseSseMessages(text) {
  const messages = [];
  for (const block of String(text).split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data.trim()) continue;
    try {
      messages.push(JSON.parse(data));
    } catch {
      // skip non-JSON events
    }
  }
  return messages;
}

function decodeMessages(text, contentType) {
  const ct = String(contentType || "").toLowerCase();
  const sse = ct.includes("text/event-stream") || (!ct.includes("json") && /^\s*(event|data|id|retry):/m.test(text));
  let messages = [];
  if (text.trim()) {
    if (sse) messages = parseSseMessages(text);
    else {
      try {
        const parsed = JSON.parse(text);
        messages = Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        messages = [];
      }
    }
  }
  return { sse, messages };
}

function lowerHeaders(h) {
  const out = {};
  if (!h || typeof h !== "object") return out;
  for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
  return out;
}

// ---------- sources: live HTTP or offline fixture ----------

function liveSource(timeoutMs) {
  async function request(method, url, { headers = {}, body } = {}) {
    let res;
    try {
      res = await fetch(url, { method, headers, body, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
      return { networkError: timedOut ? "timed out after " + timeoutMs + " ms" : String(err?.cause?.code || err?.cause?.message || err?.message || err) };
    }
    const text = (await res.text().catch(() => "")).slice(0, MAX_BODY);
    const h = {};
    res.headers.forEach((v, k) => (h[k.toLowerCase()] = v));
    return { status: res.status, headers: h, text };
  }
  return {
    kind: "live",
    mcp: (url, method, payload, headers) => request(method, url, { headers, body: payload === undefined ? undefined : JSON.stringify(payload) }),
    getJson: (url) => request("GET", url, { headers: { accept: "application/json", "user-agent": TOOL + "/" + VERSION } }),
  };
}

function fixtureResponse(rec) {
  if (!isObject(rec)) return null;
  const headers = lowerHeaders(rec.headers);
  let text = "";
  if (typeof rec.bodyText === "string") text = rec.bodyText;
  else if (typeof rec.body === "string") text = rec.body;
  else if (rec.body !== undefined && rec.body !== null) {
    text = typeof rec.body === "object" && headers["content-type"]?.includes("text/event-stream")
      ? "event: message\ndata: " + JSON.stringify(rec.body) + "\n\n"
      : JSON.stringify(rec.body);
  }
  if (!headers["content-type"] && text) headers["content-type"] = "application/json";
  return { status: Number(rec.status ?? 200), headers, text };
}

function fixtureSource(fx) {
  const docs = isObject(fx.documents) ? fx.documents : {};
  const lookupDoc = (url) => {
    for (const [k, v] of Object.entries(docs)) if (k === url || stripSlash(k) === stripSlash(url)) return fixtureResponse(v);
    return null;
  };
  return {
    kind: "fixture",
    async mcp(url, method, payload, headers) {
      const authed = !!headers.authorization;
      if (method === "DELETE") return fixtureResponse(fx.delete) ?? { status: 405, headers: {}, text: "" };
      const m = payload?.method;
      if (m === "initialize") {
        if (authed && fx.authenticatedInitialize) return fixtureResponse(fx.authenticatedInitialize);
        if (fx.initialize) return fixtureResponse(fx.initialize);
        if (Array.isArray(fx.tools)) {
          const headers = fx.sessionId ? { "mcp-session-id": String(fx.sessionId) } : {};
          return fixtureResponse({ status: 200, headers, body: { jsonrpc: "2.0", id: payload.id, result: {
            protocolVersion: fx.protocolVersion ?? PROTOCOL_VERSION, capabilities: fx.capabilities ?? {},
            serverInfo: fx.serverInfo ?? { name: "fixture", version: "1.0.0" } } } });
        }
        return { missing: true };
      }
      if (m === "notifications/initialized") return fixtureResponse(fx.initialized ?? fx.notificationsInitialized) ?? { status: 202, headers: {}, text: "" };
      if (m === "tools/list") {
        if (fx.toolsList) return fixtureResponse(fx.toolsList);
        if (Array.isArray(fx.tools)) {
          return fixtureResponse({ status: 200, body: { jsonrpc: "2.0", id: payload.id, result: { tools: fx.tools } } });
        }
        return { missing: true };
      }
      return { missing: true };
    },
    async getJson(url) {
      const direct = lookupDoc(url);
      if (direct) return direct;
      if (url.includes("oauth-protected-resource") && fx.prm) return fixtureResponse(isObject(fx.prm) && "body" in fx.prm ? fx.prm : { status: 200, body: fx.prm });
      if ((url.includes("oauth-authorization-server") || url.includes("openid-configuration")) && fx.as) {
        return fixtureResponse(isObject(fx.as) && "body" in fx.as ? fx.as : { status: 200, body: fx.as });
      }
      return { status: 404, headers: {}, text: "" };
    },
  };
}

function rpcResult(resp, id) {
  const { sse, messages } = decodeMessages(resp.text || "", resp.headers?.["content-type"]);
  const match = messages.find((m) => isObject(m) && m.id === id && ("result" in m || "error" in m));
  const any = match ?? messages.find((m) => isObject(m) && ("result" in m || "error" in m)) ?? null;
  return { sse, message: any, idMatch: !!match };
}

// ---------- report ----------

function makeReport(input) {
  const checks = [];
  return {
    input,
    checks,
    add(id, status, message, remediation = null, extra = {}) {
      checks.push({ id, stage: RULES[id].stage, status, message, remediation, ...extra });
    },
  };
}

function stageStatus(checks, stage) {
  const mine = checks.filter((c) => c.stage === stage);
  if (!mine.length) return { status: "SKIP", errors: 0, warnings: 0, checks: 0 };
  const errors = mine.filter((c) => c.status === "fail").length;
  const warnings = mine.filter((c) => c.status === "warn").length;
  const evaluated = mine.filter((c) => c.status !== "skip").length;
  return { status: errors ? "FAIL" : evaluated ? "PASS" : "SKIP", errors, warnings, checks: mine.length };
}

// ---------- input resolution ----------

async function resolveInput(input) {
  if (typeof input !== "string" || !input.trim()) throw new UsageError("Missing <url-or-fixture> argument");
  if (/^https?:\/\//i.test(input)) {
    const u = parseHttpUrl(input);
    if (!u) throw new UsageError("Invalid URL: " + input);
    return { kind: "live", url: u.href, fixture: null };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) throw new UsageError("Only http:// and https:// URLs are accepted: " + input);
  const path = resolve(input);
  let st;
  try {
    st = await stat(path);
  } catch {
    throw new UsageError("Input is neither an http(s) URL nor a readable fixture file: " + input);
  }
  if (!st.isFile()) throw new UsageError("Fixture path is not a file: " + input);
  let fx;
  try {
    fx = JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    throw new UsageError("Fixture is not valid JSON: " + err.message);
  }
  if (!isObject(fx)) throw new UsageError("Fixture must be a JSON object");
  const url = typeof fx.url === "string" ? fx.url : typeof fx.endpoint === "string" ? fx.endpoint : null;
  if (url && !parseHttpUrl(url)) throw new UsageError("Fixture url must be an http(s) URL");
  return { kind: "fixture", url: url ? new URL(url).href : null, fixture: fx };
}

// ---------- preflight ----------

export async function runPreflight({ input, token, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const target = await resolveInput(input);
  const src = target.kind === "live" ? liveSource(timeoutMs) : fixtureSource(target.fixture);
  const rep = makeReport(input);
  const endpoint = target.url;
  const details = { endpoint, sessionId: null, toolCount: null, authRequired: false, tokenUsed: false };

  // CC-HTTPS on the endpoint.
  if (endpoint) {
    const u = new URL(endpoint);
    if (u.protocol === "https:" || isLoopback(u.hostname)) rep.add("CC-HTTPS", "pass", "Endpoint " + endpoint + " uses " + (u.protocol === "https:" ? "HTTPS" : "local HTTP on loopback"));
    else rep.add("CC-HTTPS", "fail", "Endpoint " + endpoint + " uses plain HTTP on a non-local host", "Serve the connector over HTTPS with a valid certificate.");
  } else {
    rep.add("CC-HTTPS", "warn", "Fixture has no url, so transport security was not evaluated", "Add \"url\" to the fixture.");
  }

  const mcpUrl = endpoint ?? "https://fixture.invalid/mcp";
  const baseHeaders = (auth) => {
    const h = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "user-agent": TOOL + "/" + VERSION,
    };
    if (auth) h.authorization = "Bearer " + auth;
    return h;
  };
  const initPayload = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: TOOL, version: VERSION } } };

  // Unauthenticated initialize decides open vs protected.
  const probe = await src.mcp(mcpUrl, "POST", initPayload, baseHeaders(null));
  if (probe.networkError) throw new UsageError("Cannot reach " + mcpUrl + ": " + probe.networkError);
  if (probe.missing) throw new UsageError("Fixture has no initialize response or tools to evaluate");

  let initResp = probe;
  let runLifecycle = true;

  if (probe.status === 401) {
    details.authRequired = true;
    await checkOauth(rep, src, endpoint ?? mcpUrl, probe, details);
    if (token) {
      details.tokenUsed = true;
      initResp = await src.mcp(mcpUrl, "POST", initPayload, baseHeaders(token));
      if (initResp.networkError) throw new UsageError("Cannot reach " + mcpUrl + ": " + initResp.networkError);
    } else {
      runLifecycle = false;
    }
  } else {
    rep.add("CC-OAUTH-401", "skip", "Endpoint answered initialize with HTTP " + probe.status + " without an authorization challenge, so OAuth discovery is not required for open access");
    if (token) details.tokenUsed = true;
  }

  let tools = null;
  if (runLifecycle) {
    tools = await checkLifecycle(rep, src, mcpUrl, initResp, token && details.authRequired ? token : token || null, details, baseHeaders);
  } else {
    for (const id of ["CC-INIT", "CC-SESSION", "CC-NOTIF", "CC-TOOLS", "CC-DELETE"]) {
      rep.add(id, "skip", "Protected endpoint checked without --token, so the lifecycle runs after authorization");
    }
  }

  if (Array.isArray(tools)) {
    details.toolCount = tools.length;
    checkTools(rep, tools);
  } else {
    for (const id of ["CC-TITLE", "CC-ANNOT", "CC-SCHEMA"]) rep.add(id, "skip", "Tool definitions were not available, so tool metadata was not evaluated");
  }

  const findings = rep.checks
    .filter((c) => c.status === "fail" || c.status === "warn")
    .map((c) => ({ id: c.id, stage: c.stage, severity: c.status === "fail" ? "error" : "warning", message: c.message, remediation: c.remediation }));
  const stages = {};
  for (const s of STAGES) stages[s] = stageStatus(rep.checks, s);
  const ok = !findings.some((f) => f.severity === "error");
  return {
    ok,
    verdict: ok ? "READY" : "BLOCKED",
    input,
    source: target.kind,
    endpoint,
    authRequired: details.authRequired,
    tokenUsed: details.tokenUsed,
    sessionId: details.sessionId,
    toolCount: details.toolCount,
    stages: { oauth: stages.oauth, lifecycle: stages.lifecycle, tools: stages.tools, transport: stages.transport },
    summary: {
      checks: rep.checks.length,
      passed: rep.checks.filter((c) => c.status === "pass").length,
      errors: findings.filter((f) => f.severity === "error").length,
      warnings: findings.filter((f) => f.severity === "warning").length,
      skipped: rep.checks.filter((c) => c.status === "skip").length,
    },
    findings,
    checks: rep.checks,
  };
}

async function fetchJsonDoc(src, candidates) {
  const tried = [];
  for (const url of candidates) {
    const r = await src.getJson(url);
    if (r.networkError) {
      tried.push({ url, error: r.networkError });
      continue;
    }
    tried.push({ url, status: r.status });
    if (r.status >= 200 && r.status < 300) {
      try {
        const doc = JSON.parse(r.text);
        if (isObject(doc)) return { url, doc, tried };
      } catch {
        // not JSON, try next candidate
      }
    }
  }
  return { url: null, doc: null, tried };
}

async function checkOauth(rep, src, resourceUrl, probe, details) {
  const wa = probe.headers["www-authenticate"] || "";
  const rm = parseResourceMetadata(wa);
  if (hasBearerChallenge(wa) && rm) {
    rep.add("CC-OAUTH-401", "pass", "401 carries WWW-Authenticate Bearer with resource_metadata " + rm);
  } else if (hasBearerChallenge(wa)) {
    rep.add("CC-OAUTH-401", "warn", "401 carries WWW-Authenticate Bearer without resource_metadata, so PRM is discovered from well-known URLs", "Add resource_metadata=\"<PRM URL>\" to the WWW-Authenticate header (RFC 9728 section 5.1).");
  } else {
    rep.add("CC-OAUTH-401", "fail", "401 response has no WWW-Authenticate Bearer challenge" + (wa ? " (got: " + wa.slice(0, 120) + ")" : ""), 'Return HTTP 401 with WWW-Authenticate: Bearer resource_metadata="<PRM URL>".');
  }
  if (rm && !secureUrl(rm)) rep.add("CC-HTTPS", "fail", "resource_metadata URL " + rm + " is not HTTPS", "Advertise the PRM document over HTTPS.");

  const prmRes = await fetchJsonDoc(src, prmCandidates(resourceUrl, rm && parseHttpUrl(rm) ? rm : null));
  const prm = prmRes.doc;
  let authServers = [];
  if (!prm) {
    rep.add("CC-PRM", "fail", "No RFC 9728 Protected Resource Metadata found", "Serve JSON metadata at " + prmCandidates(resourceUrl, rm).join(" or ") + ".", { tried: prmRes.tried });
    rep.add("CC-PRM-SLASH", "skip", "PRM not available");
  } else {
    const problems = [];
    if (!nonEmptyString(prm.resource)) problems.push("resource is missing");
    if (!isStringArray(prm.authorization_servers) || !prm.authorization_servers.length) problems.push("authorization_servers is missing or empty");
    else authServers = prm.authorization_servers;
    if (problems.length) rep.add("CC-PRM", "fail", "PRM at " + prmRes.url + " is incomplete: " + problems.join("; "), 'Serve PRM with "resource" and a non-empty "authorization_servers" array.');
    else rep.add("CC-PRM", "pass", "PRM discovered at " + prmRes.url + " with " + authServers.length + " authorization server(s)");

    if (nonEmptyString(prm.resource)) {
      const mm = classifyMismatch(resourceUrl, prm.resource);
      if (!mm) rep.add("CC-PRM-SLASH", "pass", "PRM resource " + prm.resource + " exactly matches the connector URL");
      else if (mm === "trailing-slash") rep.add("CC-PRM-SLASH", "fail", "PRM resource " + prm.resource + " differs from the connector URL " + resourceUrl + " by a trailing slash", 'Set PRM "resource" to exactly ' + resourceUrl + ".");
      else rep.add("CC-PRM-SLASH", "fail", "PRM resource " + prm.resource + " does not match the connector URL " + resourceUrl, 'Set PRM "resource" to exactly ' + resourceUrl + ".");
    } else rep.add("CC-PRM-SLASH", "skip", "PRM resource missing");
  }
  details.prm = prm ? { url: prmRes.url, resource: prm.resource ?? null } : null;

  if (!authServers.length) {
    for (const id of ["CC-AS", "CC-AS-PKCE", "CC-DCR"]) rep.add(id, "skip", "No authorization server advertised in PRM");
    return;
  }
  const issuer = authServers[0];
  if (!secureUrl(issuer)) rep.add("CC-HTTPS", "fail", "Authorization server " + issuer + " is not HTTPS", "Use an HTTPS issuer identifier.");
  const asRes = await fetchJsonDoc(src, asCandidates(issuer));
  const as = asRes.doc;
  if (!as) {
    rep.add("CC-AS", "fail", "No RFC 8414 or OIDC metadata found for authorization server " + issuer, "Serve metadata at " + asCandidates(issuer).join(" or ") + ".", { tried: asRes.tried });
    rep.add("CC-AS-PKCE", "skip", "AS metadata not available");
    rep.add("CC-DCR", "skip", "AS metadata not available");
    return;
  }
  const asProblems = [];
  const issuerMm = classifyMismatch(issuer, as.issuer);
  if (issuerMm) asProblems.push("issuer " + JSON.stringify(as.issuer ?? null) + " does not exactly match " + issuer + (issuerMm === "trailing-slash" ? " (trailing-slash drift)" : ""));
  for (const k of ["authorization_endpoint", "token_endpoint"]) if (!nonEmptyString(as[k])) asProblems.push(k + " is missing");
  if (as.response_types_supported !== undefined && (!isStringArray(as.response_types_supported) || !as.response_types_supported.includes("code"))) asProblems.push('response_types_supported does not include "code"');
  if (asProblems.length) rep.add("CC-AS", "fail", "AS metadata at " + asRes.url + ": " + asProblems.join("; "), 'Serve AS metadata whose "issuer" equals ' + issuer + " and that lists authorization_endpoint and token_endpoint.");
  else rep.add("CC-AS", "pass", "AS metadata discovered at " + asRes.url + " with issuer " + as.issuer);
  for (const k of ["authorization_endpoint", "token_endpoint"]) {
    if (nonEmptyString(as[k]) && !secureUrl(as[k])) rep.add("CC-HTTPS", "fail", k + " " + as[k] + " is not HTTPS", "Serve OAuth endpoints over HTTPS.");
  }

  const pkce = as.code_challenge_methods_supported;
  if (isStringArray(pkce) && pkce.includes("S256")) rep.add("CC-AS-PKCE", "pass", "code_challenge_methods_supported includes S256");
  else rep.add("CC-AS-PKCE", "fail", "code_challenge_methods_supported " + (pkce === undefined ? "is missing" : "is " + JSON.stringify(pkce)) + " and does not advertise S256", 'Add "code_challenge_methods_supported": ["S256"] to the AS metadata and require PKCE S256.');

  const reg = as.registration_endpoint;
  if (!nonEmptyString(reg)) rep.add("CC-DCR", "fail", "registration_endpoint is not advertised in AS metadata", 'Enable RFC 7591 Dynamic Client Registration and advertise "registration_endpoint" in the AS metadata.');
  else if (!parseHttpUrl(reg)) rep.add("CC-DCR", "fail", "registration_endpoint " + reg + " is not an absolute http(s) URL", "Advertise an absolute HTTPS registration_endpoint.");
  else if (!secureUrl(reg)) rep.add("CC-DCR", "fail", "registration_endpoint " + reg + " is not HTTPS", "Serve the registration endpoint over HTTPS.");
  else rep.add("CC-DCR", "pass", "registration_endpoint " + reg + " is advertised");
  details.as = { url: asRes.url, issuer: as.issuer ?? null };
}

async function checkLifecycle(rep, src, mcpUrl, initResp, token, details, baseHeaders) {
  const init = rpcResult(initResp, 1);
  const result = isObject(init.message) ? init.message.result : undefined;
  const okStatus = initResp.status >= 200 && initResp.status < 300;
  if (!okStatus || !isObject(result)) {
    const detail = initResp.status === 401 ? "HTTP 401" + (token ? " (the bearer token was rejected)" : "") : !okStatus ? "HTTP " + initResp.status : isObject(init.message?.error) ? "JSON-RPC error " + JSON.stringify(init.message.error).slice(0, 160) : "no JSON-RPC result" + (initResp.text ? " (body: " + initResp.text.slice(0, 80) + ")" : "");
    rep.add("CC-INIT", "fail", "initialize failed: " + detail, "Answer POST initialize with HTTP 200, Content-Type application/json or text/event-stream, and a JSON-RPC result with protocolVersion, capabilities, and serverInfo.");
    for (const id of ["CC-SESSION", "CC-NOTIF", "CC-TOOLS", "CC-DELETE"]) rep.add(id, "skip", "initialize failed");
    return null;
  }
  const initProblems = [];
  if (typeof result.protocolVersion !== "string" || !PROTOCOL_VERSION_RE.test(result.protocolVersion)) initProblems.push("protocolVersion is missing or not a YYYY-MM-DD string");
  if (!isObject(result.serverInfo) || !nonEmptyString(result.serverInfo.name) || !nonEmptyString(result.serverInfo.version)) initProblems.push("serverInfo.name and serverInfo.version are required");
  if (initProblems.length) rep.add("CC-INIT", "fail", "initialize result incomplete: " + initProblems.join("; "), "Return protocolVersion and serverInfo { name, version } from initialize.");
  else rep.add("CC-INIT", "pass", "initialize returned protocolVersion " + result.protocolVersion + " from " + result.serverInfo.name + " " + result.serverInfo.version + (init.sse ? " over SSE" : ""));
  const negotiated = typeof result.protocolVersion === "string" && PROTOCOL_VERSION_RE.test(result.protocolVersion) ? result.protocolVersion : PROTOCOL_VERSION;

  const sessionId = initResp.headers["mcp-session-id"] || null;
  details.sessionId = sessionId;
  const followHeaders = () => {
    const h = baseHeaders(token);
    if (sessionId) h["mcp-session-id"] = sessionId;
    h["mcp-protocol-version"] = negotiated;
    return h;
  };

  // notifications/initialized
  const notif = await src.mcp(mcpUrl, "POST", { jsonrpc: "2.0", method: "notifications/initialized" }, followHeaders());
  if (notif.networkError) rep.add("CC-NOTIF", "fail", "notifications/initialized failed: " + notif.networkError, "Accept notifications/initialized with HTTP 202.");
  else if ([200, 202, 204].includes(notif.status)) rep.add("CC-NOTIF", "pass", "notifications/initialized accepted with HTTP " + notif.status);
  else rep.add("CC-NOTIF", "fail", "notifications/initialized answered HTTP " + notif.status, "Accept the notifications/initialized notification with HTTP 202 Accepted.");

  // tools/list with pagination
  const tools = [];
  let cursor;
  let toolsProblem = null;
  let sseUsed = false;
  for (let page = 0; page < 50; page++) {
    const id = 2 + page;
    const params = cursor ? { cursor } : {};
    const tl = await src.mcp(mcpUrl, "POST", { jsonrpc: "2.0", id, method: "tools/list", params }, followHeaders());
    if (tl.networkError) { toolsProblem = "network error: " + tl.networkError; break; }
    if (tl.missing) { toolsProblem = "fixture has no tools/list response"; break; }
    if (tl.status < 200 || tl.status >= 300) { toolsProblem = "HTTP " + tl.status + (sessionId && tl.status === 404 ? " (session not recognized)" : ""); break; }
    const parsed = rpcResult(tl, id);
    sseUsed = sseUsed || parsed.sse;
    const r = isObject(parsed.message) ? parsed.message.result : undefined;
    if (!isObject(r) || !Array.isArray(r.tools)) {
      toolsProblem = isObject(parsed.message?.error) ? "JSON-RPC error " + JSON.stringify(parsed.message.error).slice(0, 160) : "response has no result.tools array";
      break;
    }
    tools.push(...r.tools);
    if (nonEmptyString(r.nextCursor)) cursor = r.nextCursor;
    else { cursor = null; break; }
  }
  if (toolsProblem) rep.add("CC-TOOLS", "fail", "tools/list failed: " + toolsProblem, "Answer tools/list with HTTP 200 and a JSON-RPC result { tools: [...] } as application/json or text/event-stream.");
  else rep.add("CC-TOOLS", "pass", "tools/list returned " + tools.length + " tool(s)" + (sseUsed ? " over SSE" : ""));

  // CC-SESSION
  if (sessionId) {
    if (!SESSION_ID_RE.test(sessionId)) rep.add("CC-SESSION", "fail", "Mcp-Session-Id contains characters outside visible ASCII", "Issue an Mcp-Session-Id of visible ASCII characters (0x21 to 0x7E).");
    else if (toolsProblem && /HTTP 40[04]/.test(toolsProblem)) rep.add("CC-SESSION", "fail", "Session " + sessionId + " was issued but later requests with Mcp-Session-Id failed: " + toolsProblem, "Accept the issued Mcp-Session-Id on notifications/initialized and tools/list.");
    else if (notif.status === 404) rep.add("CC-SESSION", "fail", "Session " + sessionId + " was not recognized on notifications/initialized (HTTP 404)", "Accept the issued Mcp-Session-Id on later requests.");
    else rep.add("CC-SESSION", "pass", "Mcp-Session-Id issued and replayed on later requests");
  } else {
    rep.add("CC-SESSION", "pass", "Stateless server: no Mcp-Session-Id issued");
  }

  // DELETE teardown
  if (sessionId) {
    const del = await src.mcp(mcpUrl, "DELETE", undefined, followHeaders());
    if (del.networkError) rep.add("CC-DELETE", "warn", "DELETE session teardown failed: " + del.networkError, "Answer DELETE with 200, 204, or 405.");
    else if ([200, 204, 405].includes(del.status)) rep.add("CC-DELETE", "pass", "DELETE session teardown answered HTTP " + del.status);
    else rep.add("CC-DELETE", "warn", "DELETE session teardown answered HTTP " + del.status, "Answer DELETE with Mcp-Session-Id using 200, 204, or 405.");
  } else {
    rep.add("CC-DELETE", "skip", "No session issued, so no teardown is needed");
  }

  return toolsProblem ? null : tools;
}

function objectSchemasMissingAP(schema, path, out, depth = 0) {
  if (!isObject(schema) || depth > 12) return;
  const isObj = schema.type === "object" || (Array.isArray(schema.type) && schema.type.includes("object")) || isObject(schema.properties);
  if (isObj && schema.additionalProperties !== false) out.push(path);
  if (isObject(schema.properties)) for (const [k, v] of Object.entries(schema.properties)) objectSchemasMissingAP(v, path + ".properties." + k, out, depth + 1);
  if (schema.items) {
    if (Array.isArray(schema.items)) schema.items.forEach((v, i) => objectSchemasMissingAP(v, path + ".items[" + i + "]", out, depth + 1));
    else objectSchemasMissingAP(schema.items, path + ".items", out, depth + 1);
  }
  for (const key of ["anyOf", "oneOf", "allOf"]) if (Array.isArray(schema[key])) schema[key].forEach((v, i) => objectSchemasMissingAP(v, path + "." + key + "[" + i + "]", out, depth + 1));
}

function checkTools(rep, tools) {
  const titleBad = [];
  const descBad = [];
  const annBad = [];
  const schemaBad = [];
  const apBad = [];
  const names = new Set();
  const dupes = [];
  tools.forEach((t, i) => {
    const name = toolName(t, i);
    if (!isObject(t) || !nonEmptyString(t.name)) titleBad.push(name + " (missing name)");
    else if (names.has(t.name)) dupes.push(t.name);
    else names.add(t.name);
    if (!isObject(t) || !nonEmptyString(t.title)) titleBad.push(name + (isObject(t) && nonEmptyString(t.annotations?.title) ? " (title only in annotations.title)" : ""));
    if (!isObject(t) || !nonEmptyString(t.description)) descBad.push(name);
    const a = isObject(t) ? t.annotations : undefined;
    if (!isObject(a)) annBad.push(name + " (missing annotations)");
    else {
      const missing = ANNOTATION_KEYS.filter((k) => typeof a[k] !== "boolean");
      if (missing.length) annBad.push(name + " (missing or non-boolean: " + missing.join(", ") + ")");
    }
    const s = isObject(t) ? t.inputSchema : undefined;
    if (!isObject(s) || s.type !== "object") schemaBad.push(name + ' (inputSchema.type is not "object")');
    else {
      const missing = [];
      objectSchemasMissingAP(s, "inputSchema", missing);
      if (missing.length) apBad.push(name + " (" + missing.join(", ") + ")");
    }
  });
  const n = tools.length;
  const metaBad = [...titleBad, ...descBad.map((d) => d + " (missing description)")];
  rep.add("CC-TITLE", metaBad.length ? "fail" : "pass",
    metaBad.length ? "Tools without a title or description: " + metaBad.join("; ") : "All " + n + " tool(s) have a title and description",
    metaBad.length ? 'Add a human-readable top-level "title" and a non-empty "description" to every tool.' : null);
  rep.add("CC-ANNOT", annBad.length ? "fail" : "pass",
    annBad.length ? "Tools without all four boolean annotations: " + annBad.join("; ") : "All " + n + " tool(s) declare the four boolean annotation hints",
    annBad.length ? "Add annotations with boolean readOnlyHint, destructiveHint, idempotentHint, and openWorldHint to every tool." : null);
  const sBad = [...schemaBad, ...apBad.map((x) => x + " missing additionalProperties: false"), ...dupes.map((d) => "duplicate tool name " + d)];
  rep.add("CC-SCHEMA", sBad.length ? "fail" : "pass",
    sBad.length ? "Tool input schemas need fixes: " + sBad.join("; ") : "All " + n + ' tool(s) have inputSchema type object with additionalProperties false',
    sBad.length ? 'Set "type": "object" and "additionalProperties": false on every inputSchema object, including nested objects, and keep tool names unique.' : null);
}

export function formatText(report) {
  const lines = [TOOL + " " + VERSION];
  lines.push("Input: " + report.input + (report.source === "fixture" ? " (offline fixture)" : ""));
  if (report.endpoint && report.endpoint !== report.input) lines.push("Endpoint: " + report.endpoint);
  lines.push("Auth: " + (report.authRequired ? "OAuth 2.1 protected" + (report.tokenUsed ? ", bearer token supplied" : ", discovery only (pass --token to run the lifecycle)") : "open access"));
  if (report.toolCount !== null) lines.push("Tools: " + report.toolCount);
  lines.push("", "Stages");
  for (const [name, s] of Object.entries(report.stages)) {
    lines.push("  " + name.padEnd(10) + " " + s.status.padEnd(4) + "  errors " + s.errors + "  warnings " + s.warnings);
  }
  lines.push("");
  if (report.findings.length) {
    lines.push("Findings");
    for (const f of report.findings) {
      lines.push("  [" + f.severity + "] " + f.id + " (" + f.stage + "): " + f.message);
      if (f.remediation) lines.push("    fix: " + f.remediation);
    }
  } else {
    lines.push("Findings: none");
  }
  const s = report.summary;
  lines.push("", "Verdict: " + report.verdict + " (" + s.passed + " pass, " + s.errors + " errors, " + s.warnings + " warnings, " + s.skipped + " skipped)");
  return lines.join("\n");
}
