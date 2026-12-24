// mcp-oauth-autofix core: RFC 9728 Protected Resource Metadata, RFC 8414 OAuth 2.1
// authorization server metadata, WWW-Authenticate challenges, framework patches, live diagnosis.
// Zero dependencies. Node 22 built-ins only.

export const VERSION = "1.0.0";
export const TOOL = "mcp-oauth-autofix";
export const FRAMEWORKS = ["fastmcp", "express", "cloudflare-worker"];
export const DEFAULT_SCOPES = ["mcp:read", "mcp:write"];
export const PRM_WK = "oauth-protected-resource";
export const AS_WK = "oauth-authorization-server";

export class UsageError extends Error {}

const MAX_BODY = 1024 * 1024;

// ---------- URL and identifier helpers ----------

export function isLoopback(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}

export function parseHttpUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const u = new URL(value.trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u : null;
  } catch {
    return null;
  }
}

// Validates an identifier URL: http(s), https unless loopback, no query, no fragment.
export function checkIdentifierUrl(value, label) {
  const u = parseHttpUrl(value);
  if (!u) throw new UsageError(label + " must be an absolute http(s) URL: " + value);
  if (u.protocol !== "https:" && !isLoopback(u.hostname)) {
    throw new UsageError(label + " must use https (http is accepted for loopback hosts): " + value);
  }
  if (u.search) throw new UsageError(label + " must not contain a query component: " + value);
  if (u.hash) throw new UsageError(label + " must not contain a fragment: " + value);
  return u;
}

// Deterministic identifier form shared by the PRM resource, the AS issuer, and challenge URLs:
// lowercase scheme and host, default ports removed, a bare origin written without a trailing slash,
// any other path kept exactly as written (so /mcp and /mcp/ stay distinct identifiers).
export function canonicalIdentifier(value, label = "URL") {
  const u = checkIdentifierUrl(value, label);
  const raw = value.trim();
  const afterScheme = raw.slice(raw.indexOf("://") + 3);
  const slashAt = afterScheme.indexOf("/");
  const rawPath = slashAt === -1 ? "" : afterScheme.slice(slashAt);
  const path = rawPath === "/" ? "" : rawPath;
  return u.protocol + "//" + u.host + path;
}

function identifierPath(identifier) {
  const p = new URL(identifier).pathname;
  return p === "/" ? "" : p;
}

// RFC 8615 insertion: /.well-known/<name> goes between the authority and the identifier path.
export function wellKnownUrl(identifier, name) {
  const u = new URL(identifier);
  const path = identifierPath(identifier);
  return path ? u.origin + "/.well-known/" + name + path : u.origin + "/.well-known/" + name;
}

export function rootWellKnownUrl(identifier, name) {
  return new URL(identifier).origin + "/.well-known/" + name;
}

export function prmPaths(resource) {
  const inserted = new URL(wellKnownUrl(resource, PRM_WK)).pathname;
  return [...new Set([inserted, "/.well-known/" + PRM_WK])];
}

export function asPaths(issuer) {
  const inserted = new URL(wellKnownUrl(issuer, AS_WK)).pathname;
  const ip = identifierPath(issuer);
  const oidcAppended = ip ? ip + "/.well-known/openid-configuration" : null;
  return [...new Set([inserted, "/.well-known/" + AS_WK, oidcAppended, "/.well-known/openid-configuration"].filter(Boolean))];
}

const stripSlash = (s) => String(s).replace(/\/+$/, "");

export function classifyMismatch(expected, actual) {
  if (expected === actual) return null;
  if (typeof actual !== "string") return "invalid";
  if (stripSlash(expected) === stripSlash(actual)) return "trailing-slash";
  const a = parseHttpUrl(expected);
  const b = parseHttpUrl(actual);
  if (a && b && stripSlash(a.href) === stripSlash(b.href)) return "trailing-slash";
  return "different";
}

export function parseScopes(value) {
  if (value === undefined || value === null || value === "") return [...DEFAULT_SCOPES];
  const list = String(value).split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  if (list.length === 0) return [...DEFAULT_SCOPES];
  for (const s of list) {
    if (!/^[\x21\x23-\x5B\x5D-\x7E]+$/.test(s)) throw new UsageError("invalid scope token: " + s);
  }
  return [...new Set(list)];
}

export function normalizeFrameworks(value) {
  if (value === undefined || value === null || value === "" || value === "all") return [...FRAMEWORKS];
  const alias = { worker: "cloudflare-worker", cloudflare: "cloudflare-worker", cf: "cloudflare-worker", node: "express", python: "fastmcp" };
  const out = [];
  for (const f of String(value).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (f === "all") return [...FRAMEWORKS];
    const name = alias[f] || f;
    if (!FRAMEWORKS.includes(name)) throw new UsageError("unknown framework: " + f + " (choose fastmcp, express, cloudflare-worker, or all)");
    if (!out.includes(name)) out.push(name);
  }
  return out.length ? out : [...FRAMEWORKS];
}

// ---------- Metadata builders ----------

export function buildPrm({ resource, issuer, scopes }) {
  return {
    resource,
    authorization_servers: [issuer],
    scopes_supported: [...scopes],
    bearer_methods_supported: ["header"],
    resource_name: "MCP server",
  };
}

export function buildAsMetadata({ issuer, scopes, dcrEndpoint }) {
  const base = stripSlash(issuer);
  return {
    issuer,
    authorization_endpoint: base + "/authorize",
    token_endpoint: base + "/token",
    registration_endpoint: dcrEndpoint,
    jwks_uri: base + "/jwks",
    scopes_supported: [...scopes],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
  };
}

export function buildChallenge({ prmUrl, scopes, error }) {
  const parts = ['resource_metadata="' + prmUrl + '"'];
  if (scopes && scopes.length) parts.push('scope="' + scopes.join(" ") + '"');
  if (error) parts.push('error="' + error + '"');
  return "Bearer " + parts.join(", ");
}

export function buildConfig(opts) {
  const resource = canonicalIdentifier(opts.resource, "--resource");
  const issuer = canonicalIdentifier(opts.issuer, "--issuer");
  const scopes = Array.isArray(opts.scopes) ? opts.scopes : parseScopes(opts.scopes);
  let dcrEndpoint;
  if (opts.dcrEndpoint) {
    const d = parseHttpUrl(opts.dcrEndpoint);
    if (!d) throw new UsageError("--dcr-endpoint must be an absolute http(s) URL: " + opts.dcrEndpoint);
    if (d.protocol !== "https:" && !isLoopback(d.hostname)) throw new UsageError("--dcr-endpoint must use https: " + opts.dcrEndpoint);
    dcrEndpoint = opts.dcrEndpoint.trim();
  } else {
    dcrEndpoint = stripSlash(issuer) + "/register";
  }
  const prmUrl = wellKnownUrl(resource, PRM_WK);
  return {
    resource,
    issuer,
    scopes,
    dcr_endpoint: dcrEndpoint,
    prm_url: prmUrl,
    prm_paths: prmPaths(resource),
    as_metadata_url: wellKnownUrl(issuer, AS_WK),
    as_paths: asPaths(issuer),
    prm: buildPrm({ resource, issuer, scopes }),
    authorization_server: buildAsMetadata({ issuer, scopes, dcrEndpoint }),
    www_authenticate: buildChallenge({ prmUrl, scopes }),
  };
}

// ---------- Patch templates ----------

const pretty = (o) => JSON.stringify(o, null, 2);
const js = (v) => JSON.stringify(v);

export function expressPatch(cfg) {
  return [
    "// express-oauth-patch.mjs",
    "// Drop-in OAuth 2.1 discovery and Bearer challenge for an Express MCP server.",
    "// Generated by mcp-oauth-autofix " + VERSION + ". Zero dependencies beyond express itself.",
    "//",
    "// Usage:",
    '//   import express from "express";',
    '//   import { mountOAuthMetadata, requireBearerAuth, wwwAuthenticate } from "./express-oauth-patch.mjs";',
    "//   const app = express();",
    "//   mountOAuthMetadata(app);          // mount before your MCP routes",
    '//   app.post("/mcp", requireBearerAuth, mcpHandler);',
    "//",
    "// Mount on the resource origin (" + new URL(cfg.resource).origin + ") and the issuer origin",
    "// (" + new URL(cfg.issuer).origin + "). When both share one origin, one mount serves everything.",
    "",
    "export const RESOURCE = " + js(cfg.resource) + ";",
    "export const ISSUER = " + js(cfg.issuer) + ";",
    "export const PRM_URL = " + js(cfg.prm_url) + ";",
    "export const SCOPES = " + js(cfg.scopes) + ";",
    "",
    "export const PROTECTED_RESOURCE_METADATA = " + pretty(cfg.prm) + ";",
    "",
    "export const AUTHORIZATION_SERVER_METADATA = " + pretty(cfg.authorization_server) + ";",
    "",
    "export const PRM_PATHS = " + js(cfg.prm_paths) + ";",
    "export const AS_PATHS = " + js(cfg.as_paths) + ";",
    "",
    "// Exact RFC 9728 challenge. resource_metadata points at the PRM URL byte for byte.",
    "export function wwwAuthenticate(extra = {}) {",
    "  const parts = ['resource_metadata=\"' + PRM_URL + '\"'];",
    "  if (SCOPES.length) parts.push('scope=\"' + SCOPES.join(\" \") + '\"');",
    "  if (extra.error) parts.push('error=\"' + extra.error + '\"');",
    "  return \"Bearer \" + parts.join(\", \");",
    "}",
    "",
    "function sendJson(res, body) {",
    "  res.statusCode = 200;",
    "  res.setHeader(\"Content-Type\", \"application/json\");",
    "  res.setHeader(\"Cache-Control\", \"public, max-age=3600\");",
    "  res.setHeader(\"Access-Control-Allow-Origin\", \"*\");",
    "  res.end(JSON.stringify(body));",
    "}",
    "",
    "// Serves PRM and AS metadata. Works as Express middleware: app.use(oauthMetadataMiddleware).",
    "export function oauthMetadataMiddleware(req, res, next) {",
    "  const method = (req.method || \"GET\").toUpperCase();",
    "  const path = req.path || new URL(req.url, \"http://localhost\").pathname;",
    "  if (method === \"GET\" || method === \"HEAD\") {",
    "    if (PRM_PATHS.includes(path)) return sendJson(res, PROTECTED_RESOURCE_METADATA);",
    "    if (AS_PATHS.includes(path)) return sendJson(res, AUTHORIZATION_SERVER_METADATA);",
    "  }",
    "  return next();",
    "}",
    "",
    "// Mounts the metadata routes on an Express app or router.",
    "export function mountOAuthMetadata(app) {",
    "  app.use(oauthMetadataMiddleware);",
    "  return app;",
    "}",
    "",
    "// Rejects requests without a Bearer token using the exact RFC 9728 challenge.",
    "export function requireBearerAuth(req, res, next) {",
    "  const header = req.headers?.authorization || \"\";",
    "  const hasBearer = /^Bearer\\s+\\S+/i.test(String(header));",
    "  if (hasBearer) return next();",
    "  res.statusCode = 401;",
    "  res.setHeader(\"WWW-Authenticate\", wwwAuthenticate(header ? { error: \"invalid_token\" } : {}));",
    "  res.setHeader(\"Content-Type\", \"application/json\");",
    "  res.end(JSON.stringify({ error: header ? \"invalid_token\" : \"unauthorized\" }));",
    "}",
    "",
  ].join("\n");
}

export function cloudflarePatch(cfg) {
  return [
    "// cloudflare-worker-oauth.mjs",
    "// Drop-in OAuth 2.1 discovery and Bearer challenge for a Cloudflare Worker MCP server.",
    "// Generated by mcp-oauth-autofix " + VERSION + ". Zero dependencies.",
    "//",
    "// Usage:",
    '//   import { withOAuth } from "./cloudflare-worker-oauth.mjs";',
    "//   export default withOAuth({",
    "//     async fetch(request, env, ctx) {",
    "//       // your MCP handler; return 401 when the request carries no valid Bearer token",
    '//       return new Response("mcp");',
    "//     },",
    "//   });",
    "",
    "export const RESOURCE = " + js(cfg.resource) + ";",
    "export const ISSUER = " + js(cfg.issuer) + ";",
    "export const PRM_URL = " + js(cfg.prm_url) + ";",
    "export const SCOPES = " + js(cfg.scopes) + ";",
    "",
    "export const PROTECTED_RESOURCE_METADATA = " + pretty(cfg.prm) + ";",
    "",
    "export const AUTHORIZATION_SERVER_METADATA = " + pretty(cfg.authorization_server) + ";",
    "",
    "export const PRM_PATHS = " + js(cfg.prm_paths) + ";",
    "export const AS_PATHS = " + js(cfg.as_paths) + ";",
    "",
    "export function wwwAuthenticate(extra = {}) {",
    "  const parts = ['resource_metadata=\"' + PRM_URL + '\"'];",
    "  if (SCOPES.length) parts.push('scope=\"' + SCOPES.join(\" \") + '\"');",
    "  if (extra.error) parts.push('error=\"' + extra.error + '\"');",
    "  return \"Bearer \" + parts.join(\", \");",
    "}",
    "",
    "function metadataResponse(body) {",
    "  return new Response(JSON.stringify(body), {",
    "    status: 200,",
    "    headers: {",
    "      \"Content-Type\": \"application/json\",",
    "      \"Cache-Control\": \"public, max-age=3600\",",
    "      \"Access-Control-Allow-Origin\": \"*\",",
    "    },",
    "  });",
    "}",
    "",
    "export function unauthorizedResponse(extra = {}) {",
    "  return new Response(JSON.stringify({ error: extra.error || \"unauthorized\" }), {",
    "    status: 401,",
    "    headers: { \"Content-Type\": \"application/json\", \"WWW-Authenticate\": wwwAuthenticate(extra) },",
    "  });",
    "}",
    "",
    "// Returns a metadata Response for well-known paths, otherwise null.",
    "export function serveMetadata(request) {",
    "  const method = request.method.toUpperCase();",
    "  if (method !== \"GET\" && method !== \"HEAD\") return null;",
    "  const path = new URL(request.url).pathname;",
    "  if (PRM_PATHS.includes(path)) return metadataResponse(PROTECTED_RESOURCE_METADATA);",
    "  if (AS_PATHS.includes(path)) return metadataResponse(AUTHORIZATION_SERVER_METADATA);",
    "  return null;",
    "}",
    "",
    "// Wraps a Worker (object with fetch, or a fetch function). Serves discovery metadata and",
    "// guarantees every 401 from the MCP handler carries the exact RFC 9728 Bearer challenge.",
    "export function withOAuth(handler, options = {}) {",
    "  const call = typeof handler === \"function\" ? handler : handler.fetch.bind(handler);",
    "  const requireBearer = options.requireBearer !== false;",
    "  const resourcePath = new URL(RESOURCE).pathname;",
    "  return {",
    "    async fetch(request, env, ctx) {",
    "      const meta = serveMetadata(request);",
    "      if (meta) return meta;",
    "      const path = new URL(request.url).pathname;",
    "      const auth = request.headers.get(\"authorization\") || \"\";",
    "      const hasBearer = /^Bearer\\s+\\S+/i.test(auth);",
    "      if (requireBearer && path === resourcePath && !hasBearer) return unauthorizedResponse();",
    "      const res = await call(request, env, ctx);",
    "      if (res.status === 401) {",
    "        const headers = new Headers(res.headers);",
    "        headers.set(\"WWW-Authenticate\", wwwAuthenticate(hasBearer ? { error: \"invalid_token\" } : {}));",
    "        return new Response(res.body, { status: 401, statusText: res.statusText, headers });",
    "      }",
    "      return res;",
    "    },",
    "  };",
    "}",
    "",
    "export default withOAuth({",
    "  async fetch() {",
    "    return unauthorizedResponse();",
    "  },",
    "});",
    "",
  ].join("\n");
}

export function fastmcpPatch(cfg) {
  const pyList = (arr) => "[" + arr.map((s) => JSON.stringify(s)).join(", ") + "]";
  const pyStr = (s) => JSON.stringify(s);
  return [
    "# fastmcp_oauth_patch.py",
    "# Drop-in OAuth 2.1 discovery and Bearer challenge for a FastMCP (Starlette) MCP server.",
    "# Generated by mcp-oauth-autofix " + VERSION + ". Uses only the Starlette stack bundled with FastMCP.",
    "#",
    "# Usage:",
    "#   from fastmcp_oauth_patch import install_oauth",
    '#   mcp = FastMCP("my-server")',
    "#   app = mcp.http_app()          # Starlette app for streamable HTTP",
    "#   install_oauth(app)           # adds /.well-known routes and the 401 WWW-Authenticate middleware",
    "#",
    "# Mount on the resource origin (" + new URL(cfg.resource).origin + ") and the issuer origin",
    "# (" + new URL(cfg.issuer).origin + "). When both share one origin, one install serves everything.",
    "",
    "import json",
    "",
    "from starlette.middleware.base import BaseHTTPMiddleware",
    "from starlette.responses import JSONResponse",
    "from starlette.routing import Route",
    "",
    "RESOURCE = " + pyStr(cfg.resource),
    "ISSUER = " + pyStr(cfg.issuer),
    "PRM_URL = " + pyStr(cfg.prm_url),
    "SCOPES = " + pyList(cfg.scopes),
    "",
    "PROTECTED_RESOURCE_METADATA = json.loads(",
    "    " + JSON.stringify(JSON.stringify(cfg.prm, null, 2)),
    ")",
    "",
    "AUTHORIZATION_SERVER_METADATA = json.loads(",
    "    " + JSON.stringify(JSON.stringify(cfg.authorization_server, null, 2)),
    ")",
    "",
    "PRM_PATHS = " + pyList(cfg.prm_paths),
    "AS_PATHS = " + pyList(cfg.as_paths),
    "",
    "",
    "def www_authenticate(error=None):",
    '    """Exact RFC 9728 Bearer challenge; resource_metadata matches PRM_URL byte for byte."""',
    "    parts = ['resource_metadata=\"%s\"' % PRM_URL]",
    "    if SCOPES:",
    "        parts.append('scope=\"%s\"' % \" \".join(SCOPES))",
    "    if error:",
    "        parts.append('error=\"%s\"' % error)",
    '    return "Bearer " + ", ".join(parts)',
    "",
    "",
    "def _metadata_response(body):",
    "    return JSONResponse(",
    "        body,",
    "        headers={",
    '            "Cache-Control": "public, max-age=3600",',
    '            "Access-Control-Allow-Origin": "*",',
    "        },",
    "    )",
    "",
    "",
    "async def protected_resource_metadata(request):",
    "    return _metadata_response(PROTECTED_RESOURCE_METADATA)",
    "",
    "",
    "async def authorization_server_metadata(request):",
    "    return _metadata_response(AUTHORIZATION_SERVER_METADATA)",
    "",
    "",
    "class BearerChallengeMiddleware(BaseHTTPMiddleware):",
    '    """Adds the exact WWW-Authenticate challenge to every 401 that lacks one."""',
    "",
    "    async def dispatch(self, request, call_next):",
    "        response = await call_next(request)",
    '        if response.status_code == 401 and "www-authenticate" not in response.headers:',
    '            auth = request.headers.get("authorization", "")',
    '            has_bearer = auth.lower().startswith("bearer ") and len(auth) > 7',
    '            response.headers["WWW-Authenticate"] = www_authenticate("invalid_token" if has_bearer else None)',
    "        return response",
    "",
    "",
    "def install_oauth(app):",
    '    """Registers discovery routes and the challenge middleware on a Starlette app."""',
    '    routes = [Route(p, protected_resource_metadata, methods=["GET", "HEAD"]) for p in PRM_PATHS]',
    '    routes += [Route(p, authorization_server_metadata, methods=["GET", "HEAD"]) for p in AS_PATHS]',
    "    for route in reversed(routes):",
    "        app.router.routes.insert(0, route)",
    "    app.add_middleware(BearerChallengeMiddleware)",
    "    return app",
    "",
    "",
    "def unauthorized_response():",
    '    """401 response carrying the exact RFC 9728 challenge, for custom auth checks."""',
    '    return JSONResponse({"error": "unauthorized"}, status_code=401, headers={"WWW-Authenticate": www_authenticate()})',
    "",
  ].join("\n");
}

export const PATCH_FILES = {
  fastmcp: { name: "fastmcp_oauth_patch.py", build: fastmcpPatch },
  express: { name: "express-oauth-patch.mjs", build: expressPatch },
  "cloudflare-worker": { name: "cloudflare-worker-oauth.mjs", build: cloudflarePatch },
};

export function generateFiles(cfg, frameworks) {
  const files = {
    "oauth-protected-resource.json": pretty(cfg.prm) + "\n",
    "oauth-authorization-server.json": pretty(cfg.authorization_server) + "\n",
    "www-authenticate.txt": "WWW-Authenticate: " + cfg.www_authenticate + "\n",
  };
  for (const f of frameworks) files[PATCH_FILES[f].name] = PATCH_FILES[f].build(cfg);
  return files;
}

// ---------- WWW-Authenticate parser ----------

const TOKEN_RE = /^[!#$%&'*+.^_\`|~0-9A-Za-z-]+/;

// Parses challenges into [{ scheme, params }]. Handles quoted strings with escapes,
// commas inside quoted values, several challenges in one header, and bare tokens.
export function parseWwwAuthenticate(header) {
  const out = [];
  if (typeof header !== "string" || !header.trim()) return out;
  const s = header;
  let i = 0;
  const isWs = (c) => c === " " || c === "\t";
  const skipSep = () => { while (i < s.length && (isWs(s[i]) || s[i] === ",")) i++; };
  const readToken = () => { const m = TOKEN_RE.exec(s.slice(i)); if (!m) return null; i += m[0].length; return m[0]; };
  const readValue = () => {
    if (s[i] === '"') {
      i++;
      let v = "";
      while (i < s.length) {
        const c = s[i++];
        if (c === "\\" && i < s.length) { v += s[i++]; continue; }
        if (c === '"') return v;
        v += c;
      }
      return v;
    }
    const start = i;
    while (i < s.length && !isWs(s[i]) && s[i] !== ",") i++;
    return s.slice(start, i);
  };
  // Look ahead: is the token at i a param name followed by "="?
  const nextIsParam = () => {
    const m = TOKEN_RE.exec(s.slice(i));
    if (!m) return false;
    let j = i + m[0].length;
    while (j < s.length && isWs(s[j])) j++;
    return s[j] === "=";
  };

  skipSep();
  while (i < s.length) {
    const scheme = readToken();
    if (!scheme) { i++; continue; }
    const ch = { scheme, params: {} };
    out.push(ch);
    for (;;) {
      const before = i;
      while (i < s.length && isWs(s[i])) i++;
      const hadComma = s[i] === ",";
      if (hadComma) skipSep();
      if (i >= s.length) break;
      if (nextIsParam()) {
        const name = readToken().toLowerCase();
        while (i < s.length && isWs(s[i])) i++;
        i++; // "="
        while (i < s.length && isWs(s[i])) i++;
        ch.params[name] = readValue();
        continue;
      }
      // Not a param: either a new challenge scheme or a token68 credential.
      if (hadComma || Object.keys(ch.params).length > 0 || i > before) break;
      while (i < s.length && !isWs(s[i]) && s[i] !== ",") i++; // skip token68
    }
  }
  return out;
}

export function bearerChallenge(header) {
  return parseWwwAuthenticate(header).find((c) => c.scheme.toLowerCase() === "bearer") || null;
}

// ---------- HTTP ----------

async function fetchJson(url, { method = "GET", timeout = 10000, body, headers = {} } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, {
      method,
      redirect: "manual",
      signal: ctrl.signal,
      headers: { "X-Pilot-QA": "1", Accept: "application/json", "User-Agent": TOOL + "/" + VERSION, ...headers },
      body,
    });
    const text = (await res.text()).slice(0, MAX_BODY);
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: res.status, headers: Object.fromEntries(res.headers.entries()), json, error: null };
  } catch (e) {
    return { status: 0, headers: {}, json: null, error: e.name === "AbortError" ? "timeout" : String(e.cause?.code || e.message) };
  } finally {
    clearTimeout(timer);
  }
}

const INIT_BODY = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: TOOL, version: VERSION } } });

// ---------- Diagnose ----------

export async function diagnose(target, opts = {}) {
  const timeout = opts.timeout ?? 10000;
  const frameworks = opts.frameworks ?? [...FRAMEWORKS];
  checkIdentifierUrl(target, "target");
  const issues = [];
  const add = (id, severity, message, fix) => issues.push({ id, severity, message, fix });
  const probes = [];
  const record = (url, method, r) => probes.push({ url, method, status: r.status, error: r.error });

  let resourceUrl = target.trim();
  let prmDoc = null;
  let prmFoundAt = null;
  const inputIsPrm = new URL(resourceUrl).pathname.includes("/.well-known/" + PRM_WK);

  if (inputIsPrm) {
    const r = await fetchJson(resourceUrl, { timeout });
    record(resourceUrl, "GET", r);
    if (r.error) throw new UsageError("could not reach " + resourceUrl + ": " + r.error);
    if (r.status === 200 && r.json && typeof r.json === "object" && !Array.isArray(r.json)) {
      prmDoc = r.json;
      prmFoundAt = resourceUrl;
      // The PRM URL path encodes the resource path (RFC 8615 insertion), so derive the
      // resource identifier from it; a drifted PRM resource is then reported against it.
      const tu = new URL(resourceUrl);
      const rest = tu.pathname.slice(tu.pathname.indexOf("/.well-known/" + PRM_WK) + ("/.well-known/" + PRM_WK).length);
      resourceUrl = tu.origin + rest;
    } else {
      add("PRM-003", "error", "PRM URL " + resourceUrl + " returned HTTP " + r.status + " without a JSON document", "Serve the RFC 9728 PRM JSON at this URL");
      resourceUrl = null;
    }
  }

  let challenge = null;
  let resourceStatus = null;
  if (resourceUrl) {
    let r = await fetchJson(resourceUrl, { timeout });
    record(resourceUrl, "GET", r);
    if (r.error && !inputIsPrm) throw new UsageError("could not reach " + resourceUrl + ": " + r.error);
    let method = "GET";
    if (r.status !== 401) {
      const p = await fetchJson(resourceUrl, { method: "POST", timeout, body: INIT_BODY, headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" } });
      record(resourceUrl, "POST", p);
      if (p.status === 401 || r.error) { r = p; method = "POST"; }
    }
    resourceStatus = r.status;
    const wa = r.headers["www-authenticate"] ?? null;
    challenge = { method, status: r.status, www_authenticate: wa, params: {} };
    if (r.status !== 401) {
      add("PRM-001", "error", "Unauthenticated request to " + resourceUrl + " returned HTTP " + r.status + ", expected 401", "Return HTTP 401 with a Bearer WWW-Authenticate challenge for unauthenticated MCP requests");
    } else if (!wa) {
      add("PRM-001", "error", "HTTP 401 response has no WWW-Authenticate header", "Add the Bearer WWW-Authenticate challenge shown in the fix");
    } else {
      const b = bearerChallenge(wa);
      if (!b) add("PRM-001", "error", "WWW-Authenticate does not use the Bearer scheme: " + wa, "Use the Bearer scheme in the challenge");
      else challenge.params = b.params;
    }
  }

  // Canonical resource identifier: the URL clients call.
  let canonicalResource;
  if (resourceUrl) canonicalResource = canonicalIdentifier(resourceUrl, "resource");
  else canonicalResource = null;

  const advertised = challenge?.params?.resource_metadata;

  // Locate PRM when the input was the MCP endpoint.
  if (!inputIsPrm) {
    const candidates = [];
    if (advertised && parseHttpUrl(advertised)) candidates.push(advertised);
    candidates.push(wellKnownUrl(canonicalResource, PRM_WK), rootWellKnownUrl(canonicalResource, PRM_WK));
    for (const c of [...new Set(candidates)]) {
      const r = await fetchJson(c, { timeout });
      record(c, "GET", r);
      if (r.status === 200 && r.json && typeof r.json === "object" && !Array.isArray(r.json)) { prmDoc = r.json; prmFoundAt = c; break; }
    }
  }

  if (!canonicalResource) {
    // PRM input without a usable resource: derive from the PRM URL path.
    const u = new URL(target.trim());
    const idx = u.pathname.indexOf("/.well-known/" + PRM_WK);
    const rest = u.pathname.slice(idx + ("/.well-known/" + PRM_WK).length);
    canonicalResource = canonicalIdentifier(u.origin + rest, "resource");
  }
  const expectedPrmUrl = wellKnownUrl(canonicalResource, PRM_WK);
  if (!prmDoc && !issues.some((x) => x.id === "PRM-003")) {
    add("PRM-003", "error", "Protected Resource Metadata not found", "Serve the generated PRM at " + expectedPrmUrl);
  }

  if (challenge && challenge.status === 401 && challenge.www_authenticate) {
    if (!advertised) {
      add("PRM-002", "error", "Bearer challenge has no resource_metadata parameter", 'Add resource_metadata="' + expectedPrmUrl + '" to the WWW-Authenticate header');
    } else {
      const m = classifyMismatch(expectedPrmUrl, advertised);
      if (m === "trailing-slash") add("CHAL-001", "error", "resource_metadata has trailing-slash drift: " + advertised + " (expected " + expectedPrmUrl + ")", 'Set resource_metadata="' + expectedPrmUrl + '"');
      else if (m && advertised !== prmFoundAt) add("CHAL-001", "warn", "resource_metadata points at " + advertised + " (path-aware URL is " + expectedPrmUrl + ")", 'Prefer resource_metadata="' + expectedPrmUrl + '"');
      else if (m && prmFoundAt === advertised && advertised !== expectedPrmUrl) add("CHAL-001", "warn", "resource_metadata uses the root PRM URL " + advertised, 'Also serve the path-aware URL and advertise resource_metadata="' + expectedPrmUrl + '"');
    }
  }

  let scopes = opts.scopes ? parseScopes(opts.scopes) : null;
  if (prmDoc) {
    if (typeof prmDoc.resource !== "string") {
      add("PRM-004", "error", "PRM has no string resource identifier", 'Set "resource": "' + canonicalResource + '"');
    } else {
      const m = classifyMismatch(canonicalResource, prmDoc.resource);
      if (m === "trailing-slash") add("PRM-005", "error", 'PRM resource has trailing-slash drift: "' + prmDoc.resource + '" (resource URL is "' + canonicalResource + '")', 'Set "resource": "' + canonicalResource + '"');
      else if (m) add("PRM-005", "error", 'PRM resource "' + prmDoc.resource + '" differs from the resource URL "' + canonicalResource + '"', 'Set "resource": "' + canonicalResource + '"');
    }
    if (!Array.isArray(prmDoc.authorization_servers) || prmDoc.authorization_servers.length === 0) {
      add("PRM-004", "error", "PRM has no authorization_servers list", "Add authorization_servers with the issuer identifier");
    }
    if (!scopes && Array.isArray(prmDoc.scopes_supported)) {
      const s = prmDoc.scopes_supported.filter((x) => typeof x === "string");
      if (s.length) scopes = s;
    }
  }
  if ((!scopes || !scopes.length) && challenge?.params?.scope) scopes = challenge.params.scope.split(/\s+/).filter(Boolean);
  if (!scopes || !scopes.length) scopes = [...DEFAULT_SCOPES];

  // Authorization server.
  const issuerAdvertised = Array.isArray(prmDoc?.authorization_servers) ? prmDoc.authorization_servers.find((x) => typeof x === "string" && parseHttpUrl(x)) ?? null : null;
  let issuer;
  if (opts.issuer) issuer = canonicalIdentifier(opts.issuer, "--issuer");
  else if (issuerAdvertised) issuer = canonicalIdentifier(issuerAdvertised, "issuer");
  else issuer = new URL(canonicalResource).origin;

  let asDoc = null;
  let asFoundAt = null;
  const lookup = issuerAdvertised ?? issuer;
  const asCands = [wellKnownUrl(lookup, AS_WK), rootWellKnownUrl(lookup, AS_WK)];
  const ip = identifierPath(lookup);
  if (ip) asCands.push(new URL(lookup).origin + ip + "/.well-known/openid-configuration", new URL(lookup).origin + "/.well-known/openid-configuration" + ip);
  asCands.push(rootWellKnownUrl(lookup, "openid-configuration"));
  for (const c of [...new Set(asCands)]) {
    const r = await fetchJson(c, { timeout });
    record(c, "GET", r);
    if (r.status === 200 && r.json && typeof r.json === "object" && !Array.isArray(r.json)) { asDoc = r.json; asFoundAt = c; break; }
  }

  if (!asDoc) {
    add("AS-001", "error", "Authorization server metadata not found for issuer " + issuer, "Serve the generated AS metadata at " + wellKnownUrl(issuer, AS_WK));
  } else {
    if (typeof asDoc.issuer !== "string") {
      add("AS-002", "error", "AS metadata has no string issuer", 'Set "issuer": "' + issuer + '"');
    } else if (issuerAdvertised) {
      const m = classifyMismatch(issuerAdvertised, asDoc.issuer);
      if (m === "trailing-slash") add("AS-002", "error", 'Issuer trailing-slash drift: PRM lists "' + issuerAdvertised + '", AS metadata says "' + asDoc.issuer + '"', 'Use "' + issuer + '" in both PRM authorization_servers and AS issuer');
      else if (m) add("AS-002", "error", 'Issuer mismatch: PRM lists "' + issuerAdvertised + '", AS metadata says "' + asDoc.issuer + '"', 'Use "' + issuer + '" in both PRM authorization_servers and AS issuer');
    }
    const pkce = asDoc.code_challenge_methods_supported;
    if (!Array.isArray(pkce) || !pkce.includes("S256")) {
      add("AS-003", "error", Array.isArray(pkce) ? "code_challenge_methods_supported lacks S256: " + JSON.stringify(pkce) : "code_challenge_methods_supported is missing", 'Advertise "code_challenge_methods_supported": ["S256"]');
    }
    if (typeof asDoc.authorization_endpoint !== "string" || typeof asDoc.token_endpoint !== "string") {
      add("AS-004", "error", "authorization_endpoint or token_endpoint is missing", "Advertise authorization_endpoint and token_endpoint");
    }
    if (!Array.isArray(asDoc.response_types_supported) || !asDoc.response_types_supported.includes("code")) {
      add("AS-004", "error", "response_types_supported does not include code", 'Advertise "response_types_supported": ["code"]');
    }
    if (typeof asDoc.registration_endpoint !== "string" || !asDoc.registration_endpoint) {
      add("DCR-001", "error", "registration_endpoint (Dynamic Client Registration) is missing", 'Advertise registration_endpoint, for example "' + stripSlash(issuer) + '/register"');
    } else {
      const d = parseHttpUrl(asDoc.registration_endpoint);
      if (!d || (d.protocol !== "https:" && !isLoopback(d.hostname))) {
        add("DCR-002", "error", "registration_endpoint is not an https URL: " + asDoc.registration_endpoint, "Serve registration_endpoint over https");
      }
    }
  }

  if (challenge?.params?.scope && Array.isArray(prmDoc?.scopes_supported)) {
    for (const s of challenge.params.scope.split(/\s+/).filter(Boolean)) {
      if (!prmDoc.scopes_supported.includes(s)) add("SCOPE-001", "warn", 'Challenge scope "' + s + '" is not listed in PRM scopes_supported', 'Add "' + s + '" to scopes_supported');
    }
  }

  const errors = issues.filter((x) => x.severity === "error");
  const ok = errors.length === 0;

  const existingDcr = typeof asDoc?.registration_endpoint === "string" && parseHttpUrl(asDoc.registration_endpoint) ? asDoc.registration_endpoint : undefined;
  const cfg = buildConfig({ resource: canonicalResource, issuer, scopes, dcrEndpoint: opts.dcrEndpoint || existingDcr });
  if (asDoc) {
    for (const k of ["authorization_endpoint", "token_endpoint", "jwks_uri"]) {
      if (typeof asDoc[k] === "string") cfg.authorization_server[k] = asDoc[k];
    }
    if (Array.isArray(asDoc.grant_types_supported) && asDoc.grant_types_supported.includes("authorization_code")) {
      cfg.authorization_server.grant_types_supported = asDoc.grant_types_supported;
    }
  }
  const files = generateFiles(cfg, frameworks);

  return {
    tool: TOOL,
    version: VERSION,
    command: "diagnose",
    target,
    resource_url: resourceUrl,
    ok,
    exit_code: ok ? 0 : 1,
    summary: { errors: errors.length, warnings: issues.length - errors.length },
    challenge,
    resource_status: resourceStatus,
    observed: {
      prm_url: prmFoundAt,
      prm: prmDoc,
      issuer_in_prm: issuerAdvertised,
      as_metadata_url: asFoundAt,
      authorization_server: asDoc,
    },
    probes,
    issues,
    fix: {
      resource: cfg.resource,
      issuer: cfg.issuer,
      prm_url: cfg.prm_url,
      as_metadata_url: cfg.as_metadata_url,
      www_authenticate: cfg.www_authenticate,
      prm: cfg.prm,
      authorization_server: cfg.authorization_server,
      frameworks,
      files,
    },
  };
}
