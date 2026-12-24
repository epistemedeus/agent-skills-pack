// mcp-schema-auto-repair core: repairs MCP tools/list tool definitions to pass
// Claude, ChatGPT, and MCP Store-Gate checks, and repairs RFC 9728 Protected
// Resource Metadata. Zero dependencies. Node 22 built-ins only.
import { readFile } from "node:fs/promises";

export const VERSION = "1.0.0";
export const TOOL = "mcp-schema-auto-repair";
export const DEFAULT_SCOPES = ["mcp:read"];

export class UsageError extends Error {}
export class InputError extends Error {}

const MAX_BODY = 4 * 1024 * 1024;
const QA_HEADERS = { "X-Pilot-QA": "1", "User-Agent": TOOL + "/" + VERSION };

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------- text helpers ----------

// Replaces em dashes (U+2014) and en dashes (U+2013) with a plain hyphen,
// collapsing surrounding spaces so "a <dash> b" becomes "a - b".
export function stripDashes(s) {
  if (typeof s !== "string") return s;
  return s.replace(/\s*[\u2013\u2014]+\s*/g, (m, off, str) => (off === 0 || off + m.length === str.length ? "" : " - ")).trim();
}

export function hasDashes(s) {
  return typeof s === "string" && /[\u2013\u2014]/.test(s);
}

// get_user_orders -> Get User Orders; listUsers -> List Users; search-docs -> Search Docs
export function titleFromName(name) {
  const words = String(name)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  return words.map((w) => (/^[A-Z0-9]+$/.test(w) && w.length > 1 ? w : w[0].toUpperCase() + w.slice(1))).join(" ");
}

function sentence(title) {
  return title ? title.replace(/\.$/, "") + "." : "";
}

// ---------- verbs ----------

const READ_VERBS = new Set(["get", "list", "read", "search", "check", "fetch", "find", "lookup", "query", "describe", "show", "view", "inspect", "count", "status", "verify", "validate", "preview", "resolve", "download", "export", "ping", "health", "is", "has", "whoami"]);
const DESTRUCTIVE_VERBS = new Set(["delete", "remove", "drop", "destroy", "purge", "erase", "revoke", "clear", "truncate", "reset", "wipe", "uninstall", "cancel", "terminate"]);
const WRITE_VERBS = new Set(["create", "update", "set", "add", "put", "post", "write", "insert", "send", "submit", "upload", "edit", "modify", "patch", "publish", "register", "start", "stop", "run", "execute", "approve", "assign", "move", "rename", "enable", "disable", "sync", "import", "generate"]);
const IDEMPOTENT_WRITE_VERBS = new Set(["set", "put", "update", "enable", "disable", "rename", "assign", "sync"]);
const OPEN_WORLD_VERBS = new Set(["search", "fetch", "download", "send", "browse", "crawl", "scrape", "web"]);

export function verbOf(name) {
  const words = String(name)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
  return words[0] || "";
}

export function inferAnnotations(name) {
  const v = verbOf(name);
  if (READ_VERBS.has(v)) {
    return { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: OPEN_WORLD_VERBS.has(v) };
  }
  if (DESTRUCTIVE_VERBS.has(v)) {
    return { readOnlyHint: false, destructiveHint: true, idempotentHint: v !== "cancel" && v !== "reset", openWorldHint: false };
  }
  if (WRITE_VERBS.has(v)) {
    return { readOnlyHint: false, destructiveHint: false, idempotentHint: IDEMPOTENT_WRITE_VERBS.has(v), openWorldHint: OPEN_WORLD_VERBS.has(v) };
  }
  return { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
}

// ---------- input shape ----------

// Locates the tools array inside { result: { tools } }, { tools }, or a raw array.
export function locateTools(doc) {
  if (Array.isArray(doc)) return { shape: "array", tools: doc };
  if (isObj(doc) && isObj(doc.result) && Array.isArray(doc.result.tools)) return { shape: "result.tools", tools: doc.result.tools };
  if (isObj(doc) && Array.isArray(doc.tools)) return { shape: "tools", tools: doc.tools };
  if (isObj(doc) && isObj(doc.error)) throw new InputError("JSON-RPC error response: " + JSON.stringify(doc.error));
  throw new InputError("input must be a tools/list response { result: { tools: [...] } }, { tools: [...] }, or a tool array [...]");
}

function withTools(doc, shape, tools) {
  const out = clone(doc);
  if (shape === "array") return tools;
  if (shape === "result.tools") out.result.tools = tools;
  else out.tools = tools;
  return out;
}

// ---------- schema repair ----------

const COMBINATORS = ["oneOf", "anyOf", "allOf"];

function repairSchema(schema, path, tool, changes, top) {
  const rec = (p, action, before, after, reason) => changes.push({ tool, path: p, action, before: before === undefined ? null : before, after: after === undefined ? null : after, reason });

  if (!isObj(schema)) {
    rec(path, top ? (schema === undefined ? "add" : "replace") : "replace", schema, { type: "object", properties: {}, additionalProperties: false }, "schema must be a JSON Schema object");
    return { type: "object", properties: {}, additionalProperties: false };
  }
  const s = schema;

  if (hasDashes(s.description)) {
    const after = stripDashes(s.description);
    rec(path + ".description", "strip-dashes", s.description, after, "em or en dash removed");
    s.description = after;
  }
  if (hasDashes(s.title)) {
    const after = stripDashes(s.title);
    rec(path + ".title", "strip-dashes", s.title, after, "em or en dash removed");
    s.title = after;
  }

  if (top) {
    // Top-level combinators are flattened into a single object schema.
    const present = COMBINATORS.filter((k) => Array.isArray(s[k]) || isObj(s[k]));
    if (present.length) {
      const branches = [];
      for (const k of present) {
        const v = Array.isArray(s[k]) ? s[k] : [s[k]];
        for (const b of v) if (isObj(b)) branches.push({ kind: k, schema: b });
      }
      if (!isObj(s.properties)) s.properties = isObj(s.properties) ? s.properties : {};
      const reqSets = [];
      for (const b of branches) {
        if (isObj(b.schema.properties)) {
          for (const [k, v] of Object.entries(b.schema.properties)) if (!(k in s.properties)) s.properties[k] = clone(v);
        }
        if (Array.isArray(b.schema.required)) reqSets.push(b.schema.required.filter((x) => typeof x === "string"));
      }
      if (s.required === undefined && reqSets.length) {
        // allOf requires every branch requirement; oneOf/anyOf keep only requirements shared by all branches.
        const allAllOf = branches.every((b) => b.kind === "allOf");
        const merged = allAllOf
          ? [...new Set(reqSets.flat())]
          : reqSets.length === branches.length ? reqSets[0].filter((r) => reqSets.every((set) => set.includes(r))) : [];
        if (merged.length) s.required = merged;
      }
      for (const k of present) {
        rec(path + "." + k, "remove", s[k], undefined, "top-level " + k + " flattened into type object with merged properties");
        delete s[k];
      }
    }
    if (s.type !== "object") {
      rec(path + ".type", s.type === undefined ? "add" : "replace", s.type, "object", "inputSchema root must be type object");
      s.type = "object";
    }
  }

  const isObjectSchema = s.type === "object" || (Array.isArray(s.type) && s.type.includes("object")) || (s.type === undefined && isObj(s.properties));
  if (isObjectSchema) {
    if (s.type === undefined) {
      rec(path + ".type", "add", undefined, "object", "object schema declares type object");
      s.type = "object";
    }
    if (!isObj(s.properties)) {
      rec(path + ".properties", s.properties === undefined ? "add" : "replace", s.properties, {}, "object schema declares properties");
      s.properties = {};
    }
    if (s.additionalProperties !== false) {
      rec(path + ".additionalProperties", s.additionalProperties === undefined ? "add" : "replace", s.additionalProperties, false, "object schema closed with additionalProperties false");
      s.additionalProperties = false;
    }
    if (s.required !== undefined) {
      if (!Array.isArray(s.required)) {
        const after = typeof s.required === "string" ? [s.required] : [];
        rec(path + ".required", "replace", s.required, after, "required must be an array of property names");
        s.required = after;
      }
      const cleaned = [...new Set(s.required.filter((x) => typeof x === "string" && x in s.properties))];
      if (!same(cleaned, s.required)) {
        rec(path + ".required", "replace", s.required, cleaned, "required keeps unique names that exist in properties");
        s.required = cleaned;
      }
    }
    for (const [k, v] of Object.entries(s.properties)) {
      if (typeof v === "boolean") continue;
      s.properties[k] = repairSchema(v, path + ".properties." + k, tool, changes, false);
    }
  }

  if (isObj(s.items)) s.items = repairSchema(s.items, path + ".items", tool, changes, false);
  else if (Array.isArray(s.items)) s.items = s.items.map((it, i) => (typeof it === "boolean" ? it : repairSchema(it, path + ".items[" + i + "]", tool, changes, false)));
  if (isObj(s.additionalProperties)) s.additionalProperties = repairSchema(s.additionalProperties, path + ".additionalProperties", tool, changes, false);
  for (const key of ["$defs", "definitions", "patternProperties", "dependentSchemas"]) {
    if (isObj(s[key])) for (const [k, v] of Object.entries(s[key])) if (isObj(v)) s[key][k] = repairSchema(v, path + "." + key + "." + k, tool, changes, false);
  }
  if (!top) {
    for (const k of COMBINATORS) {
      if (Array.isArray(s[k])) s[k] = s[k].map((b, i) => (isObj(b) ? repairSchema(b, path + "." + k + "[" + i + "]", tool, changes, false) : b));
    }
  }
  for (const k of ["not", "if", "then", "else", "contains", "propertyNames"]) {
    if (isObj(s[k])) s[k] = repairSchema(s[k], path + "." + k, tool, changes, false);
  }
  return s;
}

// ---------- tool repair ----------

export function repairTool(input, index, changes, issues) {
  const label = isObj(input) && typeof input.name === "string" && input.name.trim() ? input.name : "#" + index;
  const rec = (p, action, before, after, reason) => changes.push({ tool: label, path: p, action, before: before === undefined ? null : before, after: after === undefined ? null : after, reason });
  if (!isObj(input)) {
    issues.push({ tool: label, path: "", message: "tool entry must be an object" });
    return input;
  }
  const t = clone(input);
  if (typeof t.name !== "string" || !t.name.trim()) {
    issues.push({ tool: label, path: "name", message: "tool name is missing; a name cannot be inferred" });
    return t;
  }

  const derived = titleFromName(t.name) || t.name;
  if (typeof t.title !== "string" || !t.title.trim()) {
    rec("title", "add", t.title, derived, "human-readable title derived from name");
    t.title = derived;
  } else if (hasDashes(t.title)) {
    const after = stripDashes(t.title) || derived;
    rec("title", "strip-dashes", t.title, after, "em or en dash removed");
    t.title = after;
  }
  if (typeof t.description !== "string" || !t.description.trim()) {
    rec("description", "add", t.description, sentence(t.title), "non-empty description derived from title");
    t.description = sentence(t.title);
  } else if (hasDashes(t.description)) {
    const after = stripDashes(t.description) || sentence(t.title);
    rec("description", "strip-dashes", t.description, after, "em or en dash removed");
    t.description = after;
  }

  t.inputSchema = repairSchema(t.inputSchema, "inputSchema", label, changes, true);
  if (isObj(t.outputSchema)) t.outputSchema = repairSchema(t.outputSchema, "outputSchema", label, changes, false);

  const inferred = inferAnnotations(t.name);
  if (t.annotations === undefined) {
    rec("annotations", "add", undefined, inferred, "annotations inferred from tool name verb");
    t.annotations = inferred;
  } else if (!isObj(t.annotations)) {
    rec("annotations", "replace", t.annotations, inferred, "annotations must be an object");
    t.annotations = inferred;
  } else {
    for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
      if (typeof t.annotations[k] !== "boolean") {
        rec("annotations." + k, t.annotations[k] === undefined ? "add" : "replace", t.annotations[k], inferred[k], "hint inferred from tool name verb");
        t.annotations[k] = inferred[k];
      }
    }
    if (hasDashes(t.annotations.title)) {
      const after = stripDashes(t.annotations.title);
      rec("annotations.title", "strip-dashes", t.annotations.title, after, "em or en dash removed");
      t.annotations.title = after;
    }
    if (t.annotations.readOnlyHint === true && t.annotations.destructiveHint === true) {
      rec("annotations.destructiveHint", "replace", true, false, "a read-only tool is not destructive");
      t.annotations.destructiveHint = false;
    }
  }
  return t;
}

// Returns { repaired, changes, issues, tool_count, shape }.
export function repairToolsDocument(doc) {
  const { shape, tools } = locateTools(doc);
  const changes = [];
  const issues = [];
  const seen = new Set();
  const fixed = tools.map((t, i) => {
    if (isObj(t) && typeof t.name === "string") {
      if (seen.has(t.name)) issues.push({ tool: t.name, path: "name", message: "duplicate tool name" });
      seen.add(t.name);
    }
    return repairTool(t, i, changes, issues);
  });
  return { shape, repaired: withTools(doc, shape, fixed), changes, issues, tool_count: tools.length };
}

// Checks a repaired tool list against the Store-Gate rules; returns remaining problems.
export function auditTools(tools) {
  const problems = [];
  const walk = (s, p, tool) => {
    if (!isObj(s)) return;
    const obj = s.type === "object" || (s.type === undefined && isObj(s.properties));
    if (obj && (s.additionalProperties !== false || !isObj(s.properties))) problems.push({ tool, path: p, message: "object schema not closed" });
    for (const v of Object.values(s.properties || {})) walk(v, p, tool);
    if (isObj(s.items)) walk(s.items, p, tool);
  };
  for (const t of tools) {
    if (!isObj(t)) { problems.push({ tool: null, path: "", message: "tool not an object" }); continue; }
    if (typeof t.title !== "string" || !t.title.trim()) problems.push({ tool: t.name, path: "title", message: "title missing" });
    if (typeof t.description !== "string" || !t.description.trim()) problems.push({ tool: t.name, path: "description", message: "description missing" });
    if (hasDashes(t.title) || hasDashes(t.description)) problems.push({ tool: t.name, path: "title|description", message: "dash present" });
    const s = t.inputSchema;
    if (!isObj(s) || s.type !== "object") problems.push({ tool: t.name, path: "inputSchema.type", message: "root not object" });
    else {
      for (const k of COMBINATORS) if (k in s) problems.push({ tool: t.name, path: "inputSchema." + k, message: "top-level combinator" });
      walk(s, "inputSchema", t.name);
    }
    for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
      if (!isObj(t.annotations) || typeof t.annotations[k] !== "boolean") problems.push({ tool: t.name, path: "annotations." + k, message: "hint missing" });
    }
  }
  return problems;
}

// ---------- PRM ----------

export function isLoopback(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}

// Lowercase scheme and host, strip default ports, trim the trailing slash of a bare
// origin, keep any explicit path exactly as written.
export function normalizeIdentifier(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const raw = value.trim();
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const afterScheme = raw.slice(raw.indexOf("://") + 3);
  const slashAt = afterScheme.indexOf("/");
  const rawPath = slashAt === -1 ? "" : afterScheme.slice(slashAt).replace(/[?#].*$/, "");
  const p = rawPath === "/" ? "" : rawPath;
  return u.protocol + "//" + u.host + p;
}

export function prmUrlFor(resource) {
  const u = new URL(resource);
  const p = u.pathname === "/" ? "" : u.pathname;
  return u.origin + "/.well-known/oauth-protected-resource" + p;
}

export function prmCandidateUrls(target) {
  const u = new URL(target);
  const p = u.pathname === "/" ? "" : u.pathname.replace(/\/$/, "");
  if (p.startsWith("/.well-known/")) return [u.origin + p];
  const inserted = p ? u.origin + "/.well-known/oauth-protected-resource" + p : null;
  return [...new Set([inserted, u.origin + "/.well-known/oauth-protected-resource"].filter(Boolean))];
}

export function parseWwwAuthenticate(header) {
  const out = {};
  if (typeof header !== "string") return out;
  const re = /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/g;
  let m;
  while ((m = re.exec(header))) out[m[1].toLowerCase()] = m[2] !== undefined ? m[2].replace(/\\(.)/g, "$1") : m[3];
  return out;
}

export function buildChallenge(prmUrl, scopes) {
  let s = 'Bearer resource_metadata="' + prmUrl + '"';
  if (scopes && scopes.length) s += ', scope="' + scopes.join(" ") + '"';
  return s;
}

function cleanScopes(list) {
  return [...new Set(list.map((s) => String(s).trim()).filter(Boolean))];
}

export function parseScopesCsv(value) {
  if (value === undefined || value === null) return null;
  return cleanScopes(String(value).split(/[\s,]+/));
}

// Repairs an RFC 9728 PRM document. ctx: { resource, issuer, scopes, targetUrl, challengeResourceMetadata }.
export function repairPrmDocument(doc, ctx = {}) {
  const changes = [];
  const issues = [];
  const rec = (p, action, before, after, reason) => changes.push({ path: p, action, before: before === undefined ? null : before, after: after === undefined ? null : after, reason });
  const prm = isObj(doc) ? clone(doc) : {};
  if (!isObj(doc)) rec("", doc === undefined || doc === null ? "add" : "replace", doc, {}, "PRM must be a JSON object");

  // resource
  const before = prm.resource;
  let resource = normalizeIdentifier(before);
  if (!resource && ctx.resource) resource = normalizeIdentifier(ctx.resource);
  if (!resource && ctx.targetUrl) {
    const u = new URL(ctx.targetUrl);
    const p = u.pathname;
    if (p.startsWith("/.well-known/oauth-protected-resource")) {
      const rest = p.slice("/.well-known/oauth-protected-resource".length);
      resource = normalizeIdentifier(u.origin + (rest || ""));
    } else if (!p.startsWith("/.well-known/")) {
      resource = normalizeIdentifier(u.origin + (p === "/" ? "" : p));
    }
  }
  if (!resource) {
    issues.push({ path: "resource", message: "resource identifier missing or invalid; pass --resource <url>" });
  } else if (before !== resource) {
    rec("resource", before === undefined ? "add" : "replace", before, resource, before === undefined ? "resource identifier added" : "resource identifier normalized: lowercase scheme and host, default port stripped, bare origin trailing slash trimmed");
    prm.resource = resource;
  }

  // authorization_servers
  const asBefore = prm.authorization_servers;
  let servers = Array.isArray(asBefore) ? asBefore : typeof asBefore === "string" ? [asBefore] : [];
  servers = servers.map((s) => {
    const n = normalizeIdentifier(s);
    if (!n) return null;
    const u = new URL(n);
    if (u.protocol === "http:" && !isLoopback(u.hostname)) return "https:" + n.slice("http:".length);
    return n;
  }).filter(Boolean);
  servers = [...new Set(servers)];
  if (!servers.length && ctx.issuer) {
    const n = normalizeIdentifier(ctx.issuer);
    if (n) {
      const u = new URL(n);
      servers = [u.protocol === "http:" && !isLoopback(u.hostname) ? "https:" + n.slice(5) : n];
    }
  }
  if (!servers.length && resource) servers = [new URL(resource).origin];
  if (!servers.length) issues.push({ path: "authorization_servers", message: "no authorization server could be determined; pass --issuer <url>" });
  else if (!same(servers, asBefore)) {
    rec("authorization_servers", asBefore === undefined ? "add" : "replace", asBefore, servers, "non-empty HTTPS authorization server list without trailing-slash drift");
    prm.authorization_servers = servers;
  }

  // bearer_methods_supported
  if (!same(prm.bearer_methods_supported, ["header"])) {
    rec("bearer_methods_supported", prm.bearer_methods_supported === undefined ? "add" : "replace", prm.bearer_methods_supported, ["header"], "bearer tokens are sent in the Authorization header");
    prm.bearer_methods_supported = ["header"];
  }

  // scopes_supported
  const scBefore = prm.scopes_supported;
  let scopes;
  if (ctx.scopes && ctx.scopes.length) scopes = cleanScopes(ctx.scopes);
  else if (Array.isArray(scBefore)) scopes = cleanScopes(scBefore);
  else if (typeof scBefore === "string") scopes = cleanScopes(scBefore.split(/[\s,]+/));
  else scopes = [...DEFAULT_SCOPES];
  if (!scopes.length) scopes = [...DEFAULT_SCOPES];
  if (!same(scopes, scBefore)) {
    rec("scopes_supported", scBefore === undefined ? "add" : "replace", scBefore, scopes, "scopes_supported present as a non-empty array");
    prm.scopes_supported = scopes;
  }

  const prmUrl = resource ? prmUrlFor(resource) : null;
  return {
    repaired: prm,
    changes,
    issues,
    resource: resource || null,
    prm_url: prmUrl,
    www_authenticate: prmUrl ? buildChallenge(prmUrl, scopes) : null,
  };
}

// ---------- sources ----------

export function isHttpUrl(s) {
  return typeof s === "string" && /^https?:\/\//i.test(s.trim());
}

async function readLocalJson(file) {
  let text;
  try { text = await readFile(file, "utf8"); } catch (e) { throw new InputError("cannot read file " + file + ": " + (e.code || e.message)); }
  try { return JSON.parse(text.replace(/^\uFEFF/, "")); } catch (e) { throw new InputError("file " + file + " is not valid JSON: " + e.message); }
}

async function httpRequest(url, { method = "GET", body, headers = {}, timeout = 10000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { method, body, redirect: "follow", signal: ctrl.signal, headers: { ...QA_HEADERS, ...headers } });
    const text = (await res.text()).slice(0, MAX_BODY);
    return { status: res.status, headers: Object.fromEntries(res.headers.entries()), text, error: null };
  } catch (e) {
    return { status: 0, headers: {}, text: "", error: e.name === "AbortError" ? "timeout after " + timeout + " ms" : String(e.cause?.code || e.message) };
  } finally {
    clearTimeout(timer);
  }
}

// Parses a JSON body or an SSE stream, returning the JSON-RPC message matching id when given.
export function parseRpcBody(text, contentType = "", id) {
  const t = String(text || "");
  if (/text\/event-stream/i.test(contentType) || /^\s*(event|data|id|retry):/m.test(t)) {
    const msgs = [];
    for (const block of t.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
      if (!data.trim()) continue;
      try { msgs.push(JSON.parse(data)); } catch { /* skip non JSON events */ }
    }
    if (id !== undefined) {
      const hit = msgs.find((m) => isObj(m) && m.id === id);
      if (hit) return hit;
    }
    return msgs.find((m) => isObj(m) && (m.result !== undefined || m.error !== undefined)) || null;
  }
  try { return JSON.parse(t); } catch { return null; }
}

async function rpc(url, payload, { timeout, sessionId, protocolVersion }) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
  const r = await httpRequest(url, { method: "POST", body: JSON.stringify(payload), headers, timeout });
  return { ...r, msg: r.status ? parseRpcBody(r.text, r.headers["content-type"] || "", payload.id) : null };
}

// Fetches tools/list from a remote MCP Streamable HTTP endpoint.
export async function fetchRemoteTools(url, { timeout = 10000 } = {}) {
  const probes = [];
  const init = await rpc(url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: TOOL, version: VERSION } } }, { timeout });
  probes.push({ method: "initialize", status: init.status, error: init.error });
  if (init.error) throw new InputError("remote MCP endpoint unreachable: " + init.error);
  if (init.status === 401 || init.status === 403) throw new InputError("remote MCP endpoint requires authorization (HTTP " + init.status + "); save its tools/list JSON to a file and repair the file");
  const sessionId = init.headers["mcp-session-id"];
  const protocolVersion = init.msg?.result?.protocolVersion || "2025-06-18";
  if (init.status >= 200 && init.status < 300 && sessionId) {
    await rpc(url, { jsonrpc: "2.0", method: "notifications/initialized" }, { timeout, sessionId, protocolVersion });
  }
  const tools = [];
  let cursor;
  let pages = 0;
  do {
    const params = cursor ? { cursor } : {};
    const r = await rpc(url, { jsonrpc: "2.0", id: 2 + pages, method: "tools/list", params }, { timeout, sessionId, protocolVersion });
    probes.push({ method: "tools/list", status: r.status, error: r.error });
    if (r.error) throw new InputError("remote MCP tools/list failed: " + r.error);
    if (r.status === 401 || r.status === 403) throw new InputError("remote MCP endpoint requires authorization (HTTP " + r.status + "); save its tools/list JSON to a file and repair the file");
    if (!r.msg) throw new InputError("remote MCP tools/list returned HTTP " + r.status + " without a JSON-RPC message");
    if (r.msg.error) throw new InputError("remote MCP tools/list returned JSON-RPC error: " + JSON.stringify(r.msg.error));
    if (!Array.isArray(r.msg.result?.tools)) throw new InputError("remote MCP tools/list response has no result.tools array");
    tools.push(...r.msg.result.tools);
    cursor = r.msg.result.nextCursor;
    pages++;
  } while (cursor && pages < 50);
  return { doc: { jsonrpc: "2.0", id: 2, result: { tools } }, probes };
}

// Loads a PRM document from a local file or a live PRM or MCP URL.
export async function loadPrm(source, { timeout = 10000 } = {}) {
  if (!isHttpUrl(source)) {
    return { doc: await readLocalJson(source), source_kind: "file", fetched_from: source, probes: [] };
  }
  const probes = [];
  const candidates = [];
  const direct = await httpRequest(source, { headers: { accept: "application/json" }, timeout });
  probes.push({ url: source, method: "GET", status: direct.status, error: direct.error });
  if (direct.error) throw new InputError("remote URL unreachable: " + direct.error);
  let doc = null;
  let fetched = null;
  const tryJson = (text) => { try { const j = JSON.parse(text); return isObj(j) ? j : null; } catch { return null; } };
  const looksPrm = (j) => j && (j.resource !== undefined || j.authorization_servers !== undefined);
  if (direct.status === 200) {
    const j = tryJson(direct.text);
    if (looksPrm(j)) { doc = j; fetched = source; }
  }
  let challengeMeta = null;
  if (!doc) {
    const chal = parseWwwAuthenticate(direct.headers["www-authenticate"]);
    if (chal.resource_metadata) challengeMeta = chal.resource_metadata;
    if (!challengeMeta) {
      const post = await rpc(source, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: TOOL, version: VERSION } } }, { timeout });
      probes.push({ url: source, method: "POST initialize", status: post.status, error: post.error });
      const c2 = parseWwwAuthenticate(post.headers["www-authenticate"]);
      if (c2.resource_metadata) challengeMeta = c2.resource_metadata;
    }
    if (challengeMeta) candidates.push(challengeMeta);
    candidates.push(...prmCandidateUrls(source));
    for (const c of [...new Set(candidates)]) {
      const r = await httpRequest(c, { headers: { accept: "application/json" }, timeout });
      probes.push({ url: c, method: "GET", status: r.status, error: r.error });
      if (r.status === 200) {
        const j = tryJson(r.text);
        if (isObj(j)) { doc = j; fetched = c; break; }
      }
    }
  }
  return { doc: doc || {}, source_kind: "url", fetched_from: fetched, probes, challenge_resource_metadata: challengeMeta, targetUrl: source };
}

export async function loadTools(source, { timeout = 10000 } = {}) {
  if (!isHttpUrl(source)) return { doc: await readLocalJson(source), source_kind: "file", probes: [] };
  const r = await fetchRemoteTools(source, { timeout });
  return { doc: r.doc, source_kind: "url", probes: r.probes };
}
