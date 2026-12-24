// openapi-to-mcp-generator library. Zero dependencies, Node 22 built-ins only.
import { readFile } from "node:fs/promises";

export const VERSION = "0.9.0";
export const METHODS = ["get", "put", "post", "delete", "patch", "head", "options", "trace"];
const QA_HEADERS = { "user-agent": "openapi-to-mcp-generator/" + VERSION, "x-pilot-qa": "1", accept: "application/json, */*" };

export class SpecError extends Error {}

const DASH_RE = /[\u2013\u2014]/g;
export function cleanText(s) {
  return String(s ?? "").replace(DASH_RE, "-").replace(/\s+/g, " ").trim();
}

export function snakeCase(s) {
  return String(s)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .toLowerCase();
}

export function titleCase(name) {
  return String(name).split("_").filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
}

export function nameFromRoute(method, route) {
  const parts = [method.toLowerCase()];
  for (const seg of route.split("/").filter(Boolean)) {
    const m = /^\{(.+)\}$/.exec(seg);
    parts.push(m ? "by_" + snakeCase(m[1]) : snakeCase(seg));
  }
  return parts.filter(Boolean).join("_");
}

export function annotationsFor(method) {
  const m = method.toUpperCase();
  const a = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") Object.assign(a, { readOnlyHint: true, idempotentHint: true });
  else if (m === "PUT") a.idempotentHint = true;
  else if (m === "DELETE") Object.assign(a, { destructiveHint: true, idempotentHint: true });
  return a;
}

export function isUrl(s) {
  return /^https?:\/\//i.test(s);
}

export async function loadSpec(source, { timeoutMs = 15000 } = {}) {
  let text;
  if (isUrl(source)) {
    let res;
    try {
      res = await fetch(source, { headers: QA_HEADERS, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new SpecError("fetch failed for " + source + ": " + (e.cause?.code || e.message));
    }
    if (!res.ok) throw new SpecError("fetch failed for " + source + ": HTTP " + res.status);
    text = await res.text();
  } else {
    try {
      text = await readFile(source, "utf8");
    } catch (e) {
      throw new SpecError("cannot read " + source + ": " + e.code);
    }
  }
  let spec;
  try {
    spec = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new SpecError("invalid JSON in " + source + ": " + e.message);
  }
  validateSpec(spec);
  return spec;
}

export function validateSpec(spec) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new SpecError("spec must be a JSON object");
  if (spec.swagger) throw new SpecError("Swagger " + spec.swagger + " detected; convert to OpenAPI 3.0 or 3.1 first");
  if (typeof spec.openapi !== "string" || !/^3\./.test(spec.openapi)) throw new SpecError("missing or unsupported openapi version (expected 3.x)");
  if (!spec.paths || typeof spec.paths !== "object" || Array.isArray(spec.paths)) throw new SpecError("spec has no paths object");
}

function pointer(spec, ref) {
  if (!ref.startsWith("#")) return undefined;
  const frag = ref.slice(1);
  if (!frag.startsWith("/")) return undefined;
  let cur = spec;
  for (const raw of frag.slice(1).split("/")) {
    const key = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~");
    if (cur == null || typeof cur !== "object" || !Object.hasOwn(cur, key)) return undefined;
    cur = cur[key];
  }
  return cur;
}

export function resolveRefs(spec, node, warnings = [], stack = []) {
  if (Array.isArray(node)) return node.map((n) => resolveRefs(spec, n, warnings, stack));
  if (!node || typeof node !== "object") return node;
  if (typeof node.$ref === "string") {
    const ref = node.$ref;
    if (stack.includes(ref)) {
      warnings.push("recursive reference " + ref + " collapsed to open object");
      return { type: "object", description: "Recursive reference to " + ref };
    }
    const target = pointer(spec, ref);
    if (target === undefined) {
      warnings.push("unresolved reference " + ref);
      const { $ref, ...rest } = node;
      return Object.keys(rest).length ? resolveRefs(spec, rest, warnings, stack) : {};
    }
    const resolved = resolveRefs(spec, target, warnings, [...stack, ref]);
    const { $ref, ...siblings } = node;
    if (Object.keys(siblings).length && resolved && typeof resolved === "object" && !Array.isArray(resolved)) {
      return { ...resolved, ...resolveRefs(spec, siblings, warnings, stack) };
    }
    return resolved;
  }
  const out = {};
  for (const [k, v] of Object.entries(node)) out[k] = resolveRefs(spec, v, warnings, stack);
  return out;
}

const DROP_KEYS = new Set(["example", "examples", "xml", "externalDocs", "discriminator", "deprecated", "readOnly", "writeOnly"]);

export function strictSchema(schema, version) {
  if (schema === true || schema == null) return {};
  if (schema === false) return { not: {} };
  if (typeof schema !== "object" || Array.isArray(schema)) return {};
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (DROP_KEYS.has(k) || k === "nullable") continue;
    out[k] = v;
  }
  if (schema.nullable === true && String(version).startsWith("3.0")) {
    if (typeof out.type === "string") out.type = [out.type, "null"];
    else if (Array.isArray(out.type) && !out.type.includes("null")) out.type = [...out.type, "null"];
  }
  if (out.description) out.description = cleanText(out.description);
  if (out.title) out.title = cleanText(out.title);
  if (out.properties && typeof out.properties === "object") {
    const props = {};
    for (const [k, v] of Object.entries(out.properties)) props[k] = strictSchema(v, version);
    out.properties = props;
  }
  const isObject = out.type === "object" || (Array.isArray(out.type) && out.type.includes("object")) || !!out.properties;
  if (isObject) {
    if (!out.type) out.type = "object";
    if (!out.properties) out.properties = {};
    if (out.additionalProperties && typeof out.additionalProperties === "object") out.additionalProperties = strictSchema(out.additionalProperties, version);
    else if (out.additionalProperties !== true) out.additionalProperties = false;
    if (Array.isArray(out.required)) {
      out.required = [...new Set(out.required.filter((r) => typeof r === "string" && Object.hasOwn(out.properties, r)))];
      if (!out.required.length) delete out.required;
    } else delete out.required;
  }
  if (out.items !== undefined) out.items = Array.isArray(out.items) ? out.items.map((i) => strictSchema(i, version)) : strictSchema(out.items, version);
  for (const key of ["prefixItems", "allOf", "anyOf", "oneOf"]) {
    if (Array.isArray(out[key])) out[key] = out[key].map((s) => strictSchema(s, version));
  }
  if (out.not !== undefined && typeof out.not === "object") out.not = strictSchema(out.not, version);
  for (const key of ["$defs", "definitions"]) {
    if (out[key] && typeof out[key] === "object") {
      const d = {};
      for (const [k, v] of Object.entries(out[key])) d[k] = strictSchema(v, version);
      out[key] = d;
    }
  }
  return out;
}

function paramSchema(p, version) {
  let s;
  if (p.schema && typeof p.schema === "object") s = { ...p.schema };
  else if (p.content && typeof p.content === "object") s = { ...(Object.values(p.content)[0]?.schema || { type: "string" }) };
  else s = { type: "string" };
  if (p.description && !s.description) s.description = p.description;
  return strictSchema(s, version);
}

function pickJsonMedia(content) {
  if (!content || typeof content !== "object") return null;
  const keys = Object.keys(content);
  const k = keys.find((x) => x === "application/json") || keys.find((x) => /\+json$/i.test(x)) || keys.find((x) => x === "application/x-www-form-urlencoded") || keys[0];
  return k ? { mediaType: k, media: content[k] || {} } : null;
}

export function specBaseUrl(spec) {
  const s = Array.isArray(spec.servers) ? spec.servers[0] : null;
  if (!s || typeof s.url !== "string") return null;
  let url = s.url;
  for (const [name, v] of Object.entries(s.variables || {})) url = url.replaceAll("{" + name + "}", String(v?.default ?? ""));
  return url;
}

export function generateTools(spec, opts = {}) {
  validateSpec(spec);
  const version = spec.openapi;
  const include = opts.includeMethods ? new Set(opts.includeMethods.map((m) => m.toLowerCase())) : null;
  const warnings = [];
  const tools = [];
  const routes = {};
  const used = new Map();
  for (const [route, rawItem] of Object.entries(spec.paths)) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const item = resolveRefs(spec, rawItem, warnings);
    for (const method of METHODS) {
      const op = item[method];
      if (!op || typeof op !== "object") continue;
      if (include && !include.has(method)) continue;
      let name = op.operationId ? snakeCase(op.operationId) : nameFromRoute(method, route);
      if (!name) name = nameFromRoute(method, route);
      if (/^[0-9]/.test(name)) name = "op_" + name;
      if (used.has(name)) {
        const n = used.get(name) + 1;
        used.set(name, n);
        warnings.push("duplicate tool name " + name + " renamed to " + name + "_" + n);
        name = name + "_" + n;
      } else used.set(name, 1);

      const properties = {};
      const required = [];
      const params = [];
      for (const p of [...(Array.isArray(item.parameters) ? item.parameters : []), ...(Array.isArray(op.parameters) ? op.parameters : [])]) {
        if (!p || typeof p !== "object" || !p.name || !p.in) continue;
        const key = p.in + ":" + p.name;
        const idx = params.findIndex((x) => x.in + ":" + x.name === key);
        if (idx >= 0) params[idx] = p; else params.push(p);
      }
      const argNames = {};
      for (const p of params) {
        if (p.in === "cookie") continue;
        let arg = p.name;
        if (Object.hasOwn(properties, arg)) arg = p.in + "_" + p.name;
        argNames[p.in + ":" + p.name] = arg;
        properties[arg] = paramSchema(p, version);
        if (p.in === "path" || p.required === true) required.push(arg);
      }
      const mapping = {
        method: method.toUpperCase(),
        path: route,
        params: params.filter((p) => p.in !== "cookie").map((p) => ({ name: p.name, in: p.in, arg: argNames[p.in + ":" + p.name], style: p.style, explode: p.explode })),
      };
      const body = op.requestBody && typeof op.requestBody === "object" ? op.requestBody : null;
      if (body) {
        const picked = pickJsonMedia(body.content);
        if (picked) {
          const bs = strictSchema(picked.media.schema ?? {}, version);
          mapping.body = { mediaType: picked.mediaType };
          const objectBody = bs.type === "object" || (Array.isArray(bs.type) && bs.type.includes("object")) || !!bs.properties;
          if (objectBody && Object.keys(bs.properties || {}).length) {
            const bodyRequired = body.required === true ? bs.required || [] : [];
            mapping.body.fields = {};
            for (const [k, v] of Object.entries(bs.properties)) {
              let arg = k;
              if (Object.hasOwn(properties, arg)) arg = "body_" + k;
              properties[arg] = v;
              if (bodyRequired.includes(k)) required.push(arg);
              mapping.body.fields[k] = arg;
            }
          } else {
            let arg = "body";
            while (Object.hasOwn(properties, arg)) arg = "_" + arg;
            properties[arg] = bs;
            if (body.required === true) required.push(arg);
            mapping.body.whole = arg;
          }
        }
      }
      const routeLabel = method.toUpperCase() + " " + route;
      const title = cleanText(op.summary) || titleCase(name);
      let description = cleanText(op.description) || cleanText(op.summary) || (titleCase(name) + ".");
      if (!description.includes(routeLabel)) description += (/[.!?]$/.test(description) ? "" : ".") + " Calls " + routeLabel + ".";
      const inputSchema = { type: "object", properties, additionalProperties: false };
      if (required.length) inputSchema.required = [...new Set(required)];
      tools.push({ name, title, description, inputSchema, annotations: annotationsFor(method) });
      routes[name] = mapping;
    }
  }
  return {
    status: "ok",
    openapi: version,
    title: cleanText(spec.info?.title) || null,
    spec_version: spec.info?.version || null,
    base_url: opts.baseUrl || specBaseUrl(spec),
    tool_count: tools.length,
    tools,
    routes,
    warnings: [...new Set(warnings)],
  };
}

export function toolsDocument(result) {
  return { tools: result.tools };
}

const SERVER_TEMPLATE = "#!/usr/bin/env node\n// Generated by openapi-to-mcp-generator __VERSION__. Zero-dependency Node 22 MCP server (stdio and Streamable HTTP).\nimport http from \"node:http\";\nimport readline from \"node:readline\";\n\nconst TOOLS = __TOOLS__;\nconst ROUTES = __ROUTES__;\nconst SERVER_INFO = __SERVER_INFO__;\nconst BASE_URL = (process.env.API_BASE_URL || __BASE_URL__).replace(/\\/+$/, \"\");\n\nfunction buildRequest(name, args) {\n  const route = ROUTES[name];\n  let path = route.path;\n  const query = new URLSearchParams();\n  const headers = { accept: \"application/json, */*\", \"user-agent\": SERVER_INFO.name + \"/\" + SERVER_INFO.version };\n  for (const p of route.params) {\n    const v = args[p.arg];\n    if (v === undefined || v === null) continue;\n    if (p.in === \"path\") path = path.replace(\"{\" + p.name + \"}\", encodeURIComponent(Array.isArray(v) ? v.join(\",\") : String(v)));\n    else if (p.in === \"query\") {\n      if (Array.isArray(v)) { if (p.explode === false) query.append(p.name, v.join(\",\")); else for (const x of v) query.append(p.name, String(x)); }\n      else if (typeof v === \"object\") for (const [k, x] of Object.entries(v)) query.append(k, String(x));\n      else query.append(p.name, String(v));\n    } else if (p.in === \"header\") headers[p.name.toLowerCase()] = String(v);\n  }\n  let body;\n  if (route.body) {\n    if (route.body.whole) body = args[route.body.whole];\n    else {\n      body = {};\n      for (const [field, arg] of Object.entries(route.body.fields || {})) if (args[arg] !== undefined) body[field] = args[arg];\n    }\n    if (body !== undefined) {\n      headers[\"content-type\"] = route.body.mediaType;\n      body = route.body.mediaType === \"application/x-www-form-urlencoded\"\n        ? new URLSearchParams(Object.entries(body || {}).map(([k, v]) => [k, typeof v === \"object\" ? JSON.stringify(v) : String(v)])).toString()\n        : JSON.stringify(body);\n    }\n  }\n  const qs = query.toString();\n  return { url: BASE_URL + path + (qs ? \"?\" + qs : \"\"), init: { method: route.method, headers, body } };\n}\n\nasync function callTool(name, args) {\n  if (!ROUTES[name]) return { isError: true, content: [{ type: \"text\", text: \"Unknown tool: \" + name }] };\n  const { url, init } = buildRequest(name, args || {});\n  try {\n    const res = await fetch(url, init);\n    const text = await res.text();\n    return { isError: !res.ok, content: [{ type: \"text\", text }], structuredContent: { status: res.status, url } };\n  } catch (e) {\n    return { isError: true, content: [{ type: \"text\", text: \"Request failed: \" + (e.cause?.code || e.message) }] };\n  }\n}\n\nexport async function handleRpc(msg) {\n  if (!msg || msg.jsonrpc !== \"2.0\" || typeof msg.method !== \"string\") return { jsonrpc: \"2.0\", id: msg?.id ?? null, error: { code: -32600, message: \"Invalid Request\" } };\n  if (msg.id === undefined) return null;\n  const ok = (result) => ({ jsonrpc: \"2.0\", id: msg.id, result });\n  switch (msg.method) {\n    case \"initialize\":\n      return ok({ protocolVersion: msg.params?.protocolVersion || \"2025-06-18\", capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO });\n    case \"ping\":\n      return ok({});\n    case \"tools/list\":\n      return ok({ tools: TOOLS });\n    case \"tools/call\":\n      return ok(await callTool(msg.params?.name, msg.params?.arguments));\n    default:\n      return { jsonrpc: \"2.0\", id: msg.id, error: { code: -32601, message: \"Method not found: \" + msg.method } };\n  }\n}\n\nfunction serveStdio() {\n  const rl = readline.createInterface({ input: process.stdin });\n  const pending = new Set();\n  rl.on(\"line\", (line) => {\n    if (!line.trim()) return;\n    const task = (async () => {\n      let msg;\n      try { msg = JSON.parse(line); } catch { process.stdout.write(JSON.stringify({ jsonrpc: \"2.0\", id: null, error: { code: -32700, message: \"Parse error\" } }) + \"\\n\"); return; }\n      const res = await handleRpc(msg);\n      if (res) process.stdout.write(JSON.stringify(res) + \"\\n\");\n    })();\n    pending.add(task);\n    task.finally(() => pending.delete(task));\n  });\n  // Drain in-flight requests before exiting when stdin closes.\n  rl.on(\"close\", async () => { while (pending.size) await Promise.all([...pending]); });\n}\n\nfunction serveHttp(port) {\n  http.createServer(async (req, res) => {\n    if (req.method === \"GET\" && req.url === \"/healthz\") { res.writeHead(200, { \"content-type\": \"application/json\" }); return res.end('{\"status\":\"ok\"}'); }\n    if (req.method !== \"POST\" || !req.url.startsWith(\"/mcp\")) { res.writeHead(405, { allow: \"POST\" }); return res.end(); }\n    let raw = \"\";\n    for await (const c of req) raw += c;\n    let msg;\n    try { msg = JSON.parse(raw); } catch { res.writeHead(400, { \"content-type\": \"application/json\" }); return res.end(JSON.stringify({ jsonrpc: \"2.0\", id: null, error: { code: -32700, message: \"Parse error\" } })); }\n    const out = Array.isArray(msg) ? (await Promise.all(msg.map(handleRpc))).filter(Boolean) : await handleRpc(msg);\n    if (out === null || (Array.isArray(out) && !out.length)) { res.writeHead(202); return res.end(); }\n    res.writeHead(200, { \"content-type\": \"application/json\" });\n    res.end(JSON.stringify(out));\n  }).listen(port, process.env.HOST || \"127.0.0.1\", () => process.stderr.write(\"MCP server listening on port \" + port + \"\\n\"));\n}\n\nconst i = process.argv.indexOf(\"--http\");\nif (i >= 0) serveHttp(Number(process.argv[i + 1] || process.env.PORT || 8080));\nelse if (process.argv.includes(\"--print-tools\")) process.stdout.write(JSON.stringify({ tools: TOOLS }, null, 2) + \"\\n\");\nelse serveStdio();\n";

export function renderServer(result) {
  const info = { name: (snakeCase(result.title || "openapi") || "openapi") + "_mcp", version: result.spec_version || "1.0.0" };
  return SERVER_TEMPLATE
    .replace("__VERSION__", () => VERSION)
    .replace("__TOOLS__", () => JSON.stringify(result.tools, null, 2))
    .replace("__ROUTES__", () => JSON.stringify(result.routes, null, 2))
    .replace("__SERVER_INFO__", () => JSON.stringify(info))
    .replace("__BASE_URL__", () => JSON.stringify(result.base_url || "http://127.0.0.1:8080"));
}
