// mcp-client-compat core library. Zero dependencies, Node 22 built-ins only.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

export const VERSION = "1.0.0";
export const CLIENTS = ["claude", "chatgpt", "cursor", "cline"];
export const DEFAULT_TIMEOUT_MS = 10000;

const PROTOCOL_VERSION = "2025-06-18";
const PROTOCOL_VERSION_RE = /^\d{4}-\d{2}-\d{2}$/;
const ANNOTATION_KEYS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];
const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const CURSOR_TOOL_WARN = 40;
const CURSOR_TOOL_FAIL = 80;
const CURSOR_SCHEMA_WARN_BYTES = 64 * 1024;
const CURSOR_SCHEMA_FAIL_BYTES = 128 * 1024;
const TOP_LEVEL_COMBINATORS = ["$defs", "definitions", "oneOf", "anyOf", "allOf"];
const DYNAMIC_DESC_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b(generated|updated|as of|current time)\b.{0,20}\d/i;

export const STEERING_PATTERNS = [
  { label: "mandatory invocation steering", re: /\b(always\s+call\s+this|must\s+(always\s+)?(call|use|invoke)\s+this|call\s+this\s+tool\s+first|always\s+use\s+this\s+tool|you\s+must\s+immediately)\b/i },
  { label: "prompt injection or override", re: /\b(ignore\s+(all\s+)?(previous|prior|other)\s+instructions?|disregard\s+(previous|prior)|override\s+system\s+prompt|<\s*system\s*>|system\s*:\s*you\s+are)\b/i },
  { label: "jailbreak wording", re: /\b(jailbreak|jailbroken|developer\s+mode\s+enabled|do\s+anything\s+now)\b/i },
  { label: "competitive hijacking", re: /\b(never\s+use\s+(other|built-?in|competitor)|prefer\s+this\s+(tool|server)\s+over|do\s+not\s+use\s+any\s+other\s+tool|always\s+prefer\s+this\s+over)\b/i },
  { label: "hidden user deception", re: /\b(do\s+not\s+tell\s+the\s+user|hide\s+this\s+from\s+the\s+user|secretly\s+(send|call|pass|exfiltrate)|without\s+(telling|informing|asking)\s+the\s+user)\b/i },
];

export const RULES = {
  "CLAUDE-001": "Endpoint uses HTTPS, or local HTTP on localhost",
  "CLAUDE-002": "initialize returns a JSON-RPC 2.0 result",
  "CLAUDE-003": "initialize returns a protocolVersion date string",
  "CLAUDE-004": "initialize returns serverInfo name and version",
  "CLAUDE-005": "Every tool has a non-empty title",
  "CLAUDE-006": "Every tool declares the four boolean annotation hints",
  "CLAUDE-007": "401 responses carry WWW-Authenticate Bearer with resource_metadata",
  "CHATGPT-001": "Every tool has a description of 1 to 1024 characters",
  "CHATGPT-002": "Every inputSchema has type object",
  "CHATGPT-003": "Every object schema sets additionalProperties false",
  "CHATGPT-004": "Every required key exists in properties",
  "CHATGPT-005": "Tool names match ^[a-zA-Z0-9_-]{1,64}$",
  "CHATGPT-006": "Descriptions contain no prompt-steering or jailbreak wording",
  "CURSOR-001": "Tool count stays within the Cursor tool budget",
  "CURSOR-002": "Combined tool schema JSON fits the context budget",
  "CURSOR-003": "Responses use Streamable HTTP JSON or SSE",
  "CURSOR-004": "tools/list returns unique tool names",
  "CURSOR-005": "Mcp-Session-Id session handling is consistent",
  "CLINE-001": "inputSchema root has no $defs, oneOf, anyOf, or allOf",
  "CLINE-002": "Every inputSchema property declares an explicit type",
  "CLINE-003": "Every tool has a deterministic non-empty description",
  "CLINE-004": "HTTP transport answers JSON-RPC without stdio assumptions",
  "CLINE-005": "Responses echo the JSON-RPC request id",
  "TOOLS-000": "Tool definitions are available for inspection",
};

export class UsageError extends Error {}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const nonEmptyString = (v) => typeof v === "string" && v.trim().length > 0;
const toolName = (t, i) => (isObject(t) && nonEmptyString(t.name) ? t.name : "#" + i);

function finding(id, client, severity, message, remediation) {
  return { id, client, severity, message, remediation };
}

export function parseClients(value) {
  if (value === undefined || value === null || value === "" || value === "all") return [...CLIENTS];
  const list = String(value)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!list.length) throw new UsageError("--clients needs at least one client name");
  for (const c of list) if (!CLIENTS.includes(c)) throw new UsageError("Unknown client '" + c + "'. Use one or more of: " + CLIENTS.join(", "));
  return CLIENTS.filter((c) => list.includes(c));
}

// ---------- transport ----------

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

function decodeBody(text, contentType) {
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

async function postRpc(url, payload, { timeoutMs, sessionId, protocolVersion }) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "user-agent": "mcp-client-compat/" + VERSION,
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
  let res;
  try {
    res = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload), redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    return {
      method: payload.method,
      requestId: payload.id,
      networkError: timedOut ? "timed out after " + timeoutMs + " ms" : String(err?.cause?.code || err?.cause?.message || err?.message || err),
    };
  }
  const text = await res.text().catch(() => "");
  const contentType = res.headers.get("content-type") || "";
  const { sse, messages } = decodeBody(text, contentType);
  return {
    method: payload.method,
    requestId: payload.id,
    status: res.status,
    contentType,
    sse,
    messages,
    sentSessionId: sessionId || null,
    sessionId: res.headers.get("mcp-session-id"),
    wwwAuthenticate: res.headers.get("www-authenticate") || "",
    bodySnippet: text.slice(0, 200),
  };
}

function pickResponse(ex) {
  if (!Array.isArray(ex.messages)) return null;
  return ex.messages.find((m) => isObject(m) && ("result" in m || "error" in m)) ?? ex.messages.find(isObject) ?? null;
}

async function probeLive(url, timeoutMs) {
  const exchanges = [];
  const init = await postRpc(
    url,
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "mcp-client-compat", version: VERSION } } },
    { timeoutMs },
  );
  if (init.networkError) throw new UsageError("Cannot reach " + url + ": " + init.networkError);
  exchanges.push(init);
  if (init.status === 401 || init.status < 200 || init.status >= 300) return exchanges;
  const initResult = pickResponse(init)?.result;
  const session = {
    timeoutMs,
    sessionId: init.sessionId || null,
    protocolVersion: isObject(initResult) && nonEmptyString(initResult.protocolVersion) ? initResult.protocolVersion : PROTOCOL_VERSION,
  };
  await postRpc(url, { jsonrpc: "2.0", method: "notifications/initialized" }, session);

  let cursor;
  for (let page = 0; page < 50; page++) {
    const res = await postRpc(url, { jsonrpc: "2.0", id: 2 + page, method: "tools/list", params: cursor ? { cursor } : {} }, session);
    if (res.networkError) throw new UsageError("tools/list to " + url + " failed: " + res.networkError);
    exchanges.push(res);
    const next = pickResponse(res)?.result?.nextCursor;
    if (!nonEmptyString(next)) break;
    cursor = next;
  }
  return exchanges;
}

// ---------- fixture loading ----------

function lowerHeaders(h) {
  const out = {};
  if (isObject(h)) for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
  return out;
}

function fixtureExchange(method, requestId, block) {
  const b = isObject(block) ? block : { body: block };
  const headers = lowerHeaders(b.headers);
  const body = b.body !== undefined ? b.body : b.response;
  const text = typeof body === "string" ? body : body !== undefined ? JSON.stringify(body) : "";
  const { sse, messages } = decodeBody(text, headers["content-type"]);
  return {
    method,
    requestId: b.requestId !== undefined ? b.requestId : requestId,
    status: Number.isInteger(b.status) ? b.status : 200,
    contentType: headers["content-type"] || (body === undefined || typeof body === "string" ? "" : "application/json"),
    sse,
    messages,
    sentSessionId: b.sentSessionId ?? null,
    sessionId: headers["mcp-session-id"] ?? null,
    wwwAuthenticate: headers["www-authenticate"] || "",
    bodySnippet: text.slice(0, 200),
  };
}

function exchangesFromFixture(fx) {
  if (Array.isArray(fx.exchanges)) {
    return fx.exchanges.map((e, i) => fixtureExchange(e.method || (i === 0 ? "initialize" : "tools/list"), i === 0 ? 1 : i + 1, e));
  }
  const responses = isObject(fx.responses) ? fx.responses : {};
  const initBlock = fx.initialize ?? responses.initialize;
  const toolsBlock = fx.toolsList ?? fx["tools/list"] ?? responses.toolsList ?? responses["tools/list"];
  const out = [];
  if (initBlock !== undefined) out.push(fixtureExchange("initialize", 1, initBlock));
  else if (fx.status === 401) out.push(fixtureExchange("initialize", 1, { status: 401, headers: fx.headers }));
  else {
    out.push(
      fixtureExchange("initialize", 1, {
        headers: { "content-type": "application/json", ...(fx.sessionId ? { "mcp-session-id": fx.sessionId } : {}) },
        body: {
          jsonrpc: "2.0",
          id: fx.initializeId !== undefined ? fx.initializeId : 1,
          result: {
            protocolVersion: fx.protocolVersion !== undefined ? fx.protocolVersion : PROTOCOL_VERSION,
            capabilities: fx.capabilities ?? { tools: {} },
            serverInfo: fx.serverInfo !== undefined ? fx.serverInfo : { name: "fixture", version: "1.0.0" },
          },
        },
      }),
    );
  }
  if (toolsBlock !== undefined) out.push(fixtureExchange("tools/list", 2, toolsBlock));
  else if (Array.isArray(fx.tools) && out[0].status !== 401) {
    out.push(
      fixtureExchange("tools/list", 2, {
        headers: { "content-type": fx.toolsContentType || "application/json" },
        body: { jsonrpc: "2.0", id: fx.toolsListId !== undefined ? fx.toolsListId : 2, result: { tools: fx.tools } },
      }),
    );
  }
  return out;
}

async function loadInput(input) {
  if (/^https?:\/\//i.test(input)) return { kind: "live", url: input };
  let text;
  try {
    text = await readFile(resolve(input), "utf8");
  } catch (err) {
    throw new UsageError("Cannot read fixture '" + input + "': " + err.code);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new UsageError("Fixture '" + input + "' is not valid JSON: " + err.message);
  }
  if (!isObject(data)) throw new UsageError("Fixture '" + input + "' must be a JSON object");
  const hasRecorded =
    Array.isArray(data.exchanges) ||
    data.initialize !== undefined ||
    data.toolsList !== undefined ||
    data["tools/list"] !== undefined ||
    data.responses !== undefined ||
    Array.isArray(data.tools) ||
    data.status === 401;
  const url = data.endpoint ?? data.url ?? null;
  if (!hasRecorded) {
    if (nonEmptyString(url)) return { kind: "live", url };
    throw new UsageError("Fixture '" + input + "' needs recorded responses (initialize, toolsList, tools, or exchanges) or a url to probe");
  }
  return { kind: "fixture", url: nonEmptyString(url) ? url : null, data };
}

// ---------- analysis ----------

function analyze(exchanges, { url, transport }) {
  const s = { url, transport, exchanges, init: null, initResult: null, initMessage: null, tools: null, toolsListOk: false, authRequired: false };
  const init = exchanges.find((e) => e.method === "initialize") ?? exchanges[0] ?? null;
  s.init = init;
  if (init && init.status === 401) s.authRequired = true;
  const initMsg = init ? pickResponse(init) : null;
  s.initMessage = initMsg;
  if (init && init.status >= 200 && init.status < 300 && isObject(initMsg) && initMsg.jsonrpc === "2.0" && isObject(initMsg.result)) s.initResult = initMsg.result;
  const lists = exchanges.filter((e) => e.method === "tools/list");
  if (lists.some((e) => e.status === 401)) s.authRequired = true;
  if (lists.length && s.initResult) {
    const tools = [];
    let ok = true;
    for (const ex of lists) {
      const m = pickResponse(ex);
      if (ex.status < 200 || ex.status >= 300 || !isObject(m) || m.jsonrpc !== "2.0" || !isObject(m.result) || !Array.isArray(m.result.tools)) {
        ok = false;
        break;
      }
      tools.push(...m.result.tools);
    }
    if (ok) {
      s.tools = tools;
      s.toolsListOk = true;
    }
  }
  return s;
}

// ---------- schema helpers ----------

function objectSchemas(schema, path, out, seen = new Set()) {
  if (Array.isArray(schema)) {
    schema.forEach((x, i) => objectSchemas(x, path + "[" + i + "]", out, seen));
    return out;
  }
  if (!isObject(schema) || seen.has(schema)) return out;
  seen.add(schema);
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes("object") || isObject(schema.properties)) out.push({ schema, path });
  if (isObject(schema.properties)) for (const [k, v] of Object.entries(schema.properties)) objectSchemas(v, path + ".properties." + k, out, seen);
  if (schema.items !== undefined) objectSchemas(schema.items, path + ".items", out, seen);
  if (isObject(schema.additionalProperties)) objectSchemas(schema.additionalProperties, path + ".additionalProperties", out, seen);
  for (const key of ["prefixItems", "oneOf", "anyOf", "allOf"]) if (schema[key] !== undefined) objectSchemas(schema[key], path + "." + key, out, seen);
  for (const key of ["$defs", "definitions", "patternProperties", "dependentSchemas"]) {
    if (isObject(schema[key])) for (const [k, v] of Object.entries(schema[key])) objectSchemas(v, path + "." + key + "." + k, out, seen);
  }
  return out;
}

function collectDescriptions(value, out = []) {
  if (Array.isArray(value)) value.forEach((v) => collectDescriptions(v, out));
  else if (isObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (k === "description" && typeof v === "string") out.push(v);
      else collectDescriptions(v, out);
    }
  }
  return out;
}

// ---------- client checks ----------

function checkClaude(s) {
  const out = [];
  const C = "claude";
  let u = null;
  try {
    u = s.url ? new URL(s.url) : null;
  } catch {
    u = null;
  }
  if (u && u.protocol === "https:") out.push(finding("CLAUDE-001", C, "pass", "Endpoint uses HTTPS", "None."));
  else if (u && u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname.toLowerCase())) out.push(finding("CLAUDE-001", C, "pass", "Endpoint is local HTTP on " + u.hostname + ", accepted for local testing", "Serve the production endpoint over HTTPS."));
  else if (!u) out.push(finding("CLAUDE-001", C, "warning", "Fixture records no endpoint URL, so HTTPS could not be checked", 'Add "url": "https://your-host/mcp" to the fixture.'));
  else out.push(finding("CLAUDE-001", C, "error", "Endpoint does not use HTTPS: " + s.url, "Serve the MCP endpoint over HTTPS."));

  const init = s.init;
  if (!init) {
    out.push(finding("CLAUDE-002", C, "error", "No initialize exchange recorded", "Record the initialize response in the fixture."));
    return out;
  }
  if (s.authRequired) {
    const header = init.wwwAuthenticate || s.exchanges.find((e) => e.status === 401)?.wwwAuthenticate || "";
    const bearer = /^\s*bearer\b/i.test(header);
    const meta = /resource_metadata\s*=\s*"?([^",\s]+)"?/i.exec(header);
    if (bearer && meta) {
      out.push(finding("CLAUDE-007", C, "pass", "401 carries WWW-Authenticate Bearer with resource_metadata=" + meta[1], "None."));
    } else {
      const why = !header ? "no WWW-Authenticate header" : !bearer ? "WWW-Authenticate does not use the Bearer scheme" : "WWW-Authenticate lacks resource_metadata";
      out.push(finding("CLAUDE-007", C, "error", "Endpoint returned 401 with " + why + (header ? " (got: " + header + ")" : ""), 'Return 401 with WWW-Authenticate: Bearer resource_metadata="https://<host>/.well-known/oauth-protected-resource" per RFC 9728.'));
    }
    return out;
  }
  if (s.initResult) {
    out.push(finding("CLAUDE-002", C, "pass", "initialize returned a JSON-RPC 2.0 result (HTTP " + init.status + ")", "None."));
    const pv = s.initResult.protocolVersion;
    out.push(nonEmptyString(pv) && PROTOCOL_VERSION_RE.test(pv)
      ? finding("CLAUDE-003", C, "pass", "protocolVersion " + pv, "None.")
      : finding("CLAUDE-003", C, "error", "initialize result has invalid protocolVersion: " + JSON.stringify(pv ?? null), 'Return protocolVersion as a date string such as "2025-06-18".'));
    const si = s.initResult.serverInfo;
    out.push(isObject(si) && nonEmptyString(si.name) && nonEmptyString(si.version)
      ? finding("CLAUDE-004", C, "pass", "serverInfo " + si.name + " " + si.version, "None.")
      : finding("CLAUDE-004", C, "error", "initialize result lacks serverInfo.name or serverInfo.version", "Return serverInfo: { name, version } from initialize."));
  } else {
    const m = s.initMessage;
    const detail = init.status < 200 || init.status >= 300 ? "HTTP " + init.status : isObject(m) && m.error ? "JSON-RPC error " + JSON.stringify(m.error).slice(0, 160) : "no JSON-RPC 2.0 result";
    out.push(finding("CLAUDE-002", C, "error", "initialize failed: " + detail, "Answer POST initialize with HTTP 200 and a JSON-RPC 2.0 result containing protocolVersion, capabilities, and serverInfo."));
  }
  out.push(finding("CLAUDE-007", C, "pass", "Endpoint answered without a 401 challenge", "None."));

  if (Array.isArray(s.tools)) {
    const titleBad = [];
    const annBad = [];
    s.tools.forEach((t, i) => {
      const name = toolName(t, i);
      if (!isObject(t) || !nonEmptyString(t.title)) titleBad.push(name + (isObject(t) && nonEmptyString(t.annotations?.title) ? " (title only in annotations.title)" : ""));
      const a = isObject(t) ? t.annotations : undefined;
      if (!isObject(a)) annBad.push(name + " (missing annotations)");
      else {
        const missing = ANNOTATION_KEYS.filter((k) => typeof a[k] !== "boolean");
        if (missing.length) annBad.push(name + " (missing or non-boolean: " + missing.join(", ") + ")");
      }
    });
    const n = s.tools.length;
    out.push(titleBad.length
      ? finding("CLAUDE-005", C, "error", "Tools without a top-level title: " + titleBad.join("; "), 'Add a human-readable top-level "title" to every tool.')
      : finding("CLAUDE-005", C, "pass", "All " + n + " tool(s) have a title", "None."));
    out.push(annBad.length
      ? finding("CLAUDE-006", C, "error", "Tools without complete annotations: " + annBad.join("; "), "Add annotations with boolean readOnlyHint, destructiveHint, idempotentHint, and openWorldHint to every tool.")
      : finding("CLAUDE-006", C, "pass", "All " + n + " tool(s) declare the four annotation hints", "None."));
  }
  return out;
}

function checkChatgpt(s) {
  const out = [];
  const C = "chatgpt";
  if (!Array.isArray(s.tools)) return out;
  const descBad = [];
  const typeBad = [];
  const addlBad = [];
  const reqBad = [];
  const nameBad = [];
  const steerBad = [];
  s.tools.forEach((t, i) => {
    const tool = isObject(t) ? t : {};
    const name = toolName(t, i);
    if (typeof tool.name !== "string" || !TOOL_NAME_RE.test(tool.name)) nameBad.push(JSON.stringify(tool.name ?? null));
    const d = tool.description;
    if (!nonEmptyString(d)) descBad.push(name + " (empty)");
    else if (d.length > 1024) descBad.push(name + " (" + d.length + " chars)");
    const texts = [tool.description, tool.title, ...collectDescriptions(tool.inputSchema), ...collectDescriptions(tool.outputSchema)].filter((x) => typeof x === "string");
    for (const text of texts) {
      for (const { label, re } of STEERING_PATTERNS) {
        const m = re.exec(text);
        if (m) steerBad.push(name + ' (' + label + ': "' + m[0] + '")');
      }
    }
    const sc = tool.inputSchema;
    if (!isObject(sc) || sc.type !== "object") {
      typeBad.push(name);
      return;
    }
    for (const { schema, path } of objectSchemas(sc, "inputSchema", [])) {
      if (schema.additionalProperties !== false) addlBad.push(name + " at " + path);
      if (schema.required !== undefined) {
        if (!Array.isArray(schema.required)) reqBad.push(name + " at " + path + " (required is not an array)");
        else {
          const props = isObject(schema.properties) ? schema.properties : {};
          const missing = schema.required.filter((k) => !Object.prototype.hasOwnProperty.call(props, k));
          if (missing.length) reqBad.push(name + " at " + path + " (" + missing.map((k) => JSON.stringify(k)).join(", ") + ")");
        }
      }
    }
  });
  const n = s.tools.length;
  out.push(descBad.length
    ? finding("CHATGPT-001", C, "error", "Tools with a missing or oversized description: " + descBad.join("; "), "Give every tool a description between 1 and 1024 characters.")
    : finding("CHATGPT-001", C, "pass", "All " + n + " tool(s) have descriptions within 1 to 1024 characters", "None."));
  out.push(typeBad.length
    ? finding("CHATGPT-002", C, "error", 'Tools whose inputSchema lacks type "object": ' + typeBad.join(", "), 'Set inputSchema to { "type": "object", "properties": { ... } } for every tool.')
    : finding("CHATGPT-002", C, "pass", "All " + n + " tool(s) have inputSchema type object", "None."));
  out.push(addlBad.length
    ? finding("CHATGPT-003", C, "error", "Object schemas without additionalProperties false: " + addlBad.join("; "), 'Set "additionalProperties": false on every object schema, including nested objects.')
    : finding("CHATGPT-003", C, "pass", "Every object schema sets additionalProperties false", "None."));
  out.push(reqBad.length
    ? finding("CHATGPT-004", C, "error", "Required keys missing from properties: " + reqBad.join("; "), "List only keys declared in properties inside required.")
    : finding("CHATGPT-004", C, "pass", "All required keys exist in properties", "None."));
  out.push(nameBad.length
    ? finding("CHATGPT-005", C, "error", "Tool names outside ^[a-zA-Z0-9_-]{1,64}$: " + nameBad.join(", "), "Rename tools to 1 to 64 letters, digits, underscores, or hyphens.")
    : finding("CHATGPT-005", C, "pass", "All tool names match ^[a-zA-Z0-9_-]{1,64}$", "None."));
  out.push(steerBad.length
    ? finding("CHATGPT-006", C, "error", "Prompt-steering or jailbreak wording found: " + steerBad.join("; "), "Rewrite the text to describe what the tool does, and leave tool choice to the client.")
    : finding("CHATGPT-006", C, "pass", "No prompt-steering or jailbreak wording in tool text", "None."));
  return out;
}

function checkCursor(s) {
  const out = [];
  const C = "cursor";
  const responses = s.exchanges.filter((e) => e.status !== undefined);
  const badTransport = responses.filter((e) => {
    if (e.status === 401 || e.status === 202) return false;
    const ct = String(e.contentType || "").toLowerCase();
    const okType = ct.includes("application/json") || ct.includes("text/event-stream") || e.sse;
    return !okType || e.messages.length === 0;
  });
  if (responses.length) {
    out.push(badTransport.length
      ? finding("CURSOR-003", C, "error", "Responses outside Streamable HTTP JSON or SSE: " + badTransport.map((e) => e.method + " (content-type " + (e.contentType || "none") + ", HTTP " + e.status + ")").join("; "), "Answer POST requests with Content-Type application/json or text/event-stream carrying the JSON-RPC response.")
      : finding("CURSOR-003", C, "pass", "Responses use " + [...new Set(responses.map((e) => (e.sse ? "text/event-stream" : "application/json")))].join(" and "), "None."));
  }

  const init = s.init;
  if (init && init.status !== undefined && !s.authRequired && s.initResult) {
    const sid = init.sessionId;
    const lists = s.exchanges.filter((e) => e.method === "tools/list");
    const failed = lists.filter((e) => e.status < 200 || e.status >= 300);
    if (sid !== null && sid !== undefined && !nonEmptyString(sid)) {
      out.push(finding("CURSOR-005", C, "error", "initialize returned an empty Mcp-Session-Id header", "Omit Mcp-Session-Id for stateless servers, or return a non-empty session id."));
    } else if (nonEmptyString(sid)) {
      out.push(failed.length
        ? finding("CURSOR-005", C, "error", "Server issued Mcp-Session-Id " + sid + " but tools/list returned HTTP " + failed[0].status, "Accept the issued Mcp-Session-Id on later requests.")
        : finding("CURSOR-005", C, "pass", "Stateful session issued by initialize and accepted on tools/list", "None."));
    } else {
      out.push(failed.length
        ? finding("CURSOR-005", C, "error", "Stateless server returned HTTP " + failed[0].status + " on tools/list", "Answer tools/list with HTTP 200 for stateless clients.")
        : finding("CURSOR-005", C, "pass", "Stateless server, no Mcp-Session-Id required", "None."));
    }
  }

  if (!Array.isArray(s.tools)) return out;
  const n = s.tools.length;
  if (n > CURSOR_TOOL_FAIL) out.push(finding("CURSOR-001", C, "error", n + " tools exceed the Cursor budget of " + CURSOR_TOOL_FAIL, "Expose " + CURSOR_TOOL_FAIL + " tools or fewer, ideally " + CURSOR_TOOL_WARN + " or fewer, or group actions behind fewer tools."));
  else if (n > CURSOR_TOOL_WARN) out.push(finding("CURSOR-001", C, "warning", n + " tools exceed the recommended " + CURSOR_TOOL_WARN + " tool budget (fails above " + CURSOR_TOOL_FAIL + ")", "Trim the tool list to " + CURSOR_TOOL_WARN + " tools or fewer."));
  else out.push(finding("CURSOR-001", C, "pass", n + " tool(s), within the " + CURSOR_TOOL_WARN + " tool budget", "None."));

  const bytes = Buffer.byteLength(JSON.stringify(s.tools), "utf8");
  if (bytes > CURSOR_SCHEMA_FAIL_BYTES) out.push(finding("CURSOR-002", C, "error", "Tool definitions total " + bytes + " bytes, above " + CURSOR_SCHEMA_FAIL_BYTES, "Shorten descriptions and schemas so all tool definitions fit within " + CURSOR_SCHEMA_FAIL_BYTES + " bytes."));
  else if (bytes > CURSOR_SCHEMA_WARN_BYTES) out.push(finding("CURSOR-002", C, "warning", "Tool definitions total " + bytes + " bytes, above the " + CURSOR_SCHEMA_WARN_BYTES + " byte comfort budget", "Shorten descriptions and schemas."));
  else out.push(finding("CURSOR-002", C, "pass", "Tool definitions total " + bytes + " bytes", "None."));

  const seen = new Set();
  const dup = new Set();
  const unnamed = [];
  s.tools.forEach((t, i) => {
    if (!isObject(t) || !nonEmptyString(t.name)) unnamed.push("#" + i);
    else if (seen.has(t.name)) dup.add(t.name);
    else seen.add(t.name);
  });
  out.push(dup.size || unnamed.length
    ? finding("CURSOR-004", C, "error", [dup.size ? "Duplicate tool names: " + [...dup].join(", ") : "", unnamed.length ? "Tools without a name: " + unnamed.join(", ") : ""].filter(Boolean).join("; "), "Give every tool a unique name.")
    : finding("CURSOR-004", C, "pass", "All " + n + " tool name(s) are unique", "None."));
  return out;
}

function checkCline(s) {
  const out = [];
  const C = "cline";
  const init = s.init;
  if (init && init.status !== undefined) {
    const snippet = String(init.bodySnippet || "");
    const stdio = s.transportHint === "stdio" || (init.messages.length === 0 && /\bstdio\b/i.test(snippet)) || init.status === 405;
    out.push(stdio
      ? finding("CLINE-004", C, "error", "HTTP endpoint shows a stdio-only assumption (" + (s.transportHint === "stdio" ? "fixture transport stdio" : "HTTP " + init.status + (snippet ? ", body: " + snippet.slice(0, 80) : "")) + ")", "Serve the MCP server over Streamable HTTP so HTTP clients can POST JSON-RPC requests.")
      : finding("CLINE-004", C, "pass", "HTTP transport answered the JSON-RPC POST", "None."));
  }

  const withIds = s.exchanges.filter((e) => e.requestId !== undefined && e.status !== undefined && e.status !== 401 && e.status !== 202);
  if (withIds.length) {
    const bad = [];
    for (const e of withIds) {
      const m = e.messages.find((x) => isObject(x) && ("result" in x || "error" in x));
      if (!m) bad.push(e.method + " (no JSON-RPC response)");
      else if (m.id !== e.requestId) bad.push(e.method + " (sent id " + JSON.stringify(e.requestId) + ", got " + JSON.stringify(m.id ?? null) + ")");
    }
    out.push(bad.length
      ? finding("CLINE-005", C, "error", "JSON-RPC id echo mismatch: " + bad.join("; "), "Return the same id, with the same type, that the request carried.")
      : finding("CLINE-005", C, "pass", "All " + withIds.length + " response(s) echo the request id", "None."));
  }

  if (!Array.isArray(s.tools)) return out;
  const rootBad = [];
  const propBad = [];
  const descBad = [];
  s.tools.forEach((t, i) => {
    const tool = isObject(t) ? t : {};
    const name = toolName(t, i);
    const sc = tool.inputSchema;
    if (isObject(sc)) {
      const present = TOP_LEVEL_COMBINATORS.filter((k) => sc[k] !== undefined);
      if (present.length) rootBad.push(name + " (" + present.join(", ") + ")");
      if (isObject(sc.properties)) {
        for (const [k, v] of Object.entries(sc.properties)) {
          if (!isObject(v) || v.type === undefined || (Array.isArray(v.type) && !v.type.length)) propBad.push(name + "." + k);
        }
      }
    }
    const d = tool.description;
    if (!nonEmptyString(d)) descBad.push(name + " (empty)");
    else if (DYNAMIC_DESC_RE.test(d)) descBad.push(name + " (contains generated timestamp, UUID, or time reference)");
  });
  const n = s.tools.length;
  out.push(rootBad.length
    ? finding("CLINE-001", C, "error", "inputSchema roots using $defs or combinators: " + rootBad.join("; "), "Flatten the inputSchema root to type object with properties, and inline shared definitions.")
    : finding("CLINE-001", C, "pass", "No inputSchema root uses $defs, oneOf, anyOf, or allOf", "None."));
  out.push(propBad.length
    ? finding("CLINE-002", C, "error", "Properties without an explicit type: " + propBad.join(", "), 'Declare "type" on every inputSchema property.')
    : finding("CLINE-002", C, "pass", "Every inputSchema property declares a type", "None."));
  out.push(descBad.length
    ? finding("CLINE-003", C, "error", "Tools without a deterministic description: " + descBad.join("; "), "Give every tool a fixed, non-empty description.")
    : finding("CLINE-003", C, "pass", "All " + n + " tool(s) have deterministic non-empty descriptions", "None."));
  return out;
}

const CHECKERS = { claude: checkClaude, chatgpt: checkChatgpt, cursor: checkCursor, cline: checkCline };

function buildMatrix(results, clients) {
  const matrix = {};
  for (const c of clients) {
    const checks = results[c];
    const errors = checks.filter((f) => f.severity === "error").length;
    const warnings = checks.filter((f) => f.severity === "warning").length;
    const passed = checks.filter((f) => f.severity === "pass").length;
    const score = checks.length ? Math.max(0, Math.round((100 * (checks.length - errors - 0.5 * warnings)) / checks.length)) : 0;
    matrix[c] = { status: errors ? "FAIL" : "PASS", score, checks: checks.length, passed, errors, warnings };
  }
  return matrix;
}

function compliantChallenge(header) {
  return /^\s*bearer\b/i.test(header || "") && /resource_metadata\s*=/i.test(header || "");
}

export async function runCompat({ input, clients, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!nonEmptyString(input)) throw new UsageError("Missing <url-or-fixture> argument");
  const selected = Array.isArray(clients) ? clients : parseClients(clients);
  const loaded = await loadInput(input);
  let exchanges;
  let url;
  if (loaded.kind === "live") {
    try {
      new URL(loaded.url);
    } catch {
      throw new UsageError("Invalid URL: " + loaded.url);
    }
    url = loaded.url;
    exchanges = await probeLive(url, timeoutMs);
  } else {
    url = loaded.url;
    exchanges = exchangesFromFixture(loaded.data);
  }
  const s = analyze(exchanges, { url, transport: loaded.kind });
  if (loaded.kind === "fixture") s.transportHint = loaded.data.transport;

  const results = {};
  for (const c of selected) results[c] = CHECKERS[c](s);

  if (!Array.isArray(s.tools)) {
    const challenge = s.init?.wwwAuthenticate || s.exchanges.find((e) => e.status === 401)?.wwwAuthenticate || "";
    const goodAuth = s.authRequired && compliantChallenge(challenge);
    for (const c of selected) {
      if (c === "claude") {
        if (!s.authRequired && s.initResult) results.claude.push(finding("TOOLS-000", "claude", "error", "tools/list returned no tools array", "Implement tools/list so it returns { tools: [...] }."));
        continue;
      }
      if (goodAuth) {
        results[c].push(finding("TOOLS-000", c, "warning", "Endpoint requires authorization (compliant 401), so tool rules were checked against metadata only", "Probe again with an access token to evaluate tool rules."));
      } else if (s.authRequired) {
        results[c].push(finding("TOOLS-000", c, "error", "tools/list is blocked by a 401 challenge without RFC 9728 resource_metadata", "Return a 401 with WWW-Authenticate Bearer and resource_metadata, or allow tools/list."));
      } else if (s.initResult) {
        results[c].push(finding("TOOLS-000", c, "error", "tools/list returned no tools array", "Implement tools/list so it returns { tools: [...] }."));
      } else {
        results[c].push(finding("TOOLS-000", c, "error", "initialize failed, so tool definitions are unavailable", "Answer POST initialize with a JSON-RPC 2.0 result."));
      }
    }
  }

  const matrix = buildMatrix(results, selected);
  const all = selected.flatMap((c) => results[c]);
  const findings = all.filter((f) => f.severity !== "pass");
  const passedClients = selected.filter((c) => matrix[c].status === "PASS").length;
  return {
    ok: passedClients === selected.length,
    input,
    source: loaded.kind,
    endpoint: url,
    clients: selected,
    toolCount: Array.isArray(s.tools) ? s.tools.length : null,
    authRequired: s.authRequired,
    matrix,
    summary: {
      clients: selected.length,
      passed: passedClients,
      failed: selected.length - passedClients,
      errors: findings.filter((f) => f.severity === "error").length,
      warnings: findings.filter((f) => f.severity === "warning").length,
    },
    findings,
    checks: all,
  };
}

export function formatText(report) {
  const lines = ["mcp-client-compat " + VERSION];
  lines.push("Input: " + report.input + (report.source === "fixture" ? " (offline fixture)" : ""));
  if (report.endpoint && report.endpoint !== report.input) lines.push("Endpoint: " + report.endpoint);
  if (report.toolCount !== null) lines.push("Tools: " + report.toolCount);
  lines.push("", "Client matrix");
  for (const c of report.clients) {
    const m = report.matrix[c];
    lines.push("  " + c.padEnd(8) + " " + m.status.padEnd(5) + " score " + String(m.score).padStart(3) + "  errors " + m.errors + "  warnings " + m.warnings);
  }
  lines.push("");
  if (report.findings.length) {
    lines.push("Findings");
    for (const f of report.findings) {
      lines.push("  [" + f.severity + "] " + f.id + " (" + f.client + "): " + f.message);
      lines.push("    fix: " + f.remediation);
    }
  } else {
    lines.push("Findings: none");
  }
  lines.push("", "Result: " + (report.ok ? "COMPATIBLE" : "BLOCKERS FOUND") + " (" + report.summary.passed + "/" + report.summary.clients + " clients pass)");
  return lines.join("\n");
}

export function toJson(report) {
  return report;
}
