// mcp-store-gate core library. Zero dependencies, Node 22 built-ins only.
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";

export const VERSION = "1.0.0";
export const TARGETS = ["all", "claude", "chatgpt", "registry"];
export const DEFAULT_TIMEOUT_MS = 10000;
export const DEFAULT_LATENCY_BUDGET_MS = 5000;

const PROTOCOL_VERSION = "2025-06-18";
const ANNOTATION_KEYS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];
const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const REGISTRY_NAME_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+\/[a-zA-Z0-9._-]+$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const PROTOCOL_VERSION_RE = /^\d{4}-\d{2}-\d{2}$/;
const PACKAGE_REGISTRY_TYPES = ["npm", "pypi", "oci", "nuget", "mcpb", "docker", "cargo", "gem"];
const PACKAGE_TRANSPORTS = ["stdio", "streamable-http", "sse"];
const REMOTE_TRANSPORTS = ["streamable-http", "sse"];
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const PRIVACY_KEYS = ["privacyPolicyUrl", "privacy_policy_url", "privacyUrl", "privacy_url", "privacyPolicy", "privacy_policy", "privacy"];
const SUPPORT_KEYS = ["supportUrl", "support_url", "supportWebsite", "support", "websiteUrl", "website_url"];

export const RULES = {
  "CLAUDE-001": { target: "claude", title: "Endpoint uses HTTPS" },
  "CLAUDE-002": { target: "claude", title: "initialize returns a valid result" },
  "CLAUDE-003": { target: "claude", title: "initialize returns protocolVersion" },
  "CLAUDE-004": { target: "claude", title: "initialize returns serverInfo name and version" },
  "CLAUDE-005": { target: "claude", title: "tools/list returns tool definitions" },
  "CLAUDE-006": { target: "claude", title: "Every tool declares the four annotation hints" },
  "CLAUDE-007": { target: "claude", title: "401 responses carry WWW-Authenticate Bearer with resource_metadata" },
  "CLAUDE-008": { target: "claude", title: "Manifest privacy policy URL is valid HTTPS" },
  "CLAUDE-009": { target: "claude", title: "Manifest support URL is valid HTTPS" },
  "CHATGPT-001": { target: "chatgpt", title: "Every tool has a description of 1 to 1024 characters" },
  "CHATGPT-002": { target: "chatgpt", title: "Every inputSchema has type object and a properties object" },
  "CHATGPT-003": { target: "chatgpt", title: "Every required key exists in properties" },
  "CHATGPT-004": { target: "chatgpt", title: "Tool names match ^[a-zA-Z0-9_-]{1,64}$" },
  "CHATGPT-005": { target: "chatgpt", title: "Response latency stays under budget" },
  "REG-001": { target: "registry", title: "server.json is present and parses as a JSON object" },
  "REG-002": { target: "registry", title: "name uses reverse-DNS namespace" },
  "REG-003": { target: "registry", title: "version is semver" },
  "REG-004": { target: "registry", title: "description is non-empty" },
  "REG-005": { target: "registry", title: "At least one packages or remotes entry" },
  "REG-006": { target: "registry", title: "Every packages entry has a valid registry type and transport" },
  "REG-007": { target: "registry", title: "Every remotes entry has a valid transport and URL" },
  "REG-008": { target: "registry", title: "server.json fits the 4096-byte registry cap" },
};

export class UsageError extends Error {}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const nonEmptyString = (v) => typeof v === "string" && v.trim().length > 0;

function finding(id, severity, message, remediation) {
  return { id, target: RULES[id].target, severity, message, remediation };
}

function parseHttps(value) {
  if (!nonEmptyString(value)) return false;
  try {
    const u = new URL(value);
    return u.protocol === "https:" && u.hostname.length > 0;
  } catch {
    return false;
  }
}

export function isLocalHost(hostname) {
  return LOCAL_HOSTS.has(String(hostname).toLowerCase());
}

// ---------- transport ----------

export function parseSseMessages(text) {
  const messages = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data.trim()) continue;
    try {
      messages.push(JSON.parse(data));
    } catch {
      // ignore non-JSON events
    }
  }
  return messages;
}

async function postRpc(url, payload, { timeoutMs, sessionId, protocolVersion }) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "user-agent": "mcp-store-gate/" + VERSION,
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
  const started = performance.now();
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const latencyMs = Math.round(performance.now() - started);
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    return { networkError: timedOut ? "timed out after " + timeoutMs + " ms" : String(err?.cause?.code || err?.cause?.message || err?.message || err), latencyMs };
  }
  const text = await res.text().catch(() => "");
  const latencyMs = Math.round(performance.now() - started);
  const contentType = res.headers.get("content-type") || "";
  let messages = [];
  if (text.trim()) {
    if (contentType.includes("text/event-stream") || /^\s*(event|data|id|retry):/m.test(text)) {
      messages = parseSseMessages(text);
    } else {
      try {
        const parsed = JSON.parse(text);
        messages = Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        messages = [];
      }
    }
  }
  const id = payload.id;
  const message = id === undefined ? null : messages.find((m) => isObject(m) && m.id === id) ?? null;
  return {
    status: res.status,
    headers: res.headers,
    sessionId: res.headers.get("mcp-session-id") || sessionId || null,
    message,
    parsedAny: messages.length > 0,
    bodySnippet: text.slice(0, 200),
    latencyMs,
  };
}

function checkAuthChallenge(res) {
  const header = res.headers?.get?.("www-authenticate") || "";
  const hasBearer = /^\s*bearer\b/i.test(header);
  const meta = /resource_metadata\s*=\s*"?([^",\s]+)"?/i.exec(header);
  if (hasBearer && meta) {
    return finding(
      "CLAUDE-007",
      "pass",
      "Endpoint returned 401 with WWW-Authenticate Bearer and resource_metadata=" + meta[1],
      "Keep the challenge in place.",
    );
  }
  const why = !header
    ? "no WWW-Authenticate header"
    : !hasBearer
      ? "WWW-Authenticate does not use the Bearer scheme"
      : "WWW-Authenticate lacks a resource_metadata parameter";
  return finding(
    "CLAUDE-007",
    "error",
    "Endpoint returned 401 with " + why + (header ? " (got: " + header + ")" : ""),
    'Return 401 with WWW-Authenticate: Bearer resource_metadata="https://<host>/.well-known/oauth-protected-resource" per RFC 9728.',
  );
}

export async function probeEndpoint(url, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const probe = { url, initialize: null, tools: null, authRequired: false, findings: { claude: [] }, maxLatencyMs: 0 };

  const init = await postRpc(
    url,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "mcp-store-gate", version: VERSION } },
    },
    { timeoutMs },
  );
  probe.initialize = init;
  probe.maxLatencyMs = init.latencyMs;

  if (init.networkError) {
    probe.findings.claude.push(finding("CLAUDE-002", "error", "initialize request failed: " + init.networkError, "Make sure the MCP endpoint is reachable over HTTPS and answers POST requests."));
    return probe;
  }
  if (init.status === 401) {
    probe.findings.claude.push(checkAuthChallenge(init));
    probe.authRequired = true;
    return probe;
  }
  const msg = init.message;
  const validEnvelope = isObject(msg) && msg.jsonrpc === "2.0" && isObject(msg.result);
  if (init.status < 200 || init.status >= 300 || !validEnvelope) {
    const detail = isObject(msg) && msg.error ? "JSON-RPC error " + JSON.stringify(msg.error).slice(0, 160) : init.parsedAny ? "no JSON-RPC result for id 1" : "response body is not JSON-RPC";
    probe.findings.claude.push(finding("CLAUDE-002", "error", "initialize failed with HTTP " + init.status + ": " + detail, "Answer POST initialize with a JSON-RPC 2.0 result containing protocolVersion, capabilities, and serverInfo."));
    return probe;
  }
  probe.findings.claude.push(finding("CLAUDE-002", "pass", "initialize returned a JSON-RPC result (HTTP " + init.status + ")", "None."));

  const result = msg.result;
  if (nonEmptyString(result.protocolVersion) && PROTOCOL_VERSION_RE.test(result.protocolVersion)) {
    probe.findings.claude.push(finding("CLAUDE-003", "pass", "protocolVersion " + result.protocolVersion, "None."));
  } else {
    probe.findings.claude.push(finding("CLAUDE-003", "error", "initialize result has invalid protocolVersion: " + JSON.stringify(result.protocolVersion ?? null), "Return protocolVersion as a date string such as \"2025-06-18\"."));
  }
  const si = result.serverInfo;
  if (isObject(si) && nonEmptyString(si.name) && nonEmptyString(si.version)) {
    probe.findings.claude.push(finding("CLAUDE-004", "pass", "serverInfo " + si.name + " " + si.version, "None."));
  } else {
    probe.findings.claude.push(finding("CLAUDE-004", "error", "initialize result lacks serverInfo.name or serverInfo.version", "Return serverInfo: { name, version } from initialize."));
  }

  const session = { timeoutMs, sessionId: init.sessionId, protocolVersion: nonEmptyString(result.protocolVersion) ? result.protocolVersion : PROTOCOL_VERSION };
  await postRpc(url, { jsonrpc: "2.0", method: "notifications/initialized" }, session);

  const tools = [];
  let cursor;
  let failure = null;
  for (let page = 0; page < 50; page++) {
    const res = await postRpc(url, { jsonrpc: "2.0", id: 2 + page, method: "tools/list", params: cursor ? { cursor } : {} }, session);
    probe.maxLatencyMs = Math.max(probe.maxLatencyMs, res.latencyMs);
    if (res.networkError) {
      failure = "tools/list request failed: " + res.networkError;
      break;
    }
    if (res.status === 401) {
      probe.findings.claude.push(checkAuthChallenge(res));
      probe.authRequired = true;
      probe.tools = null;
      return probe;
    }
    const m = res.message;
    if (res.status < 200 || res.status >= 300 || !isObject(m) || m.jsonrpc !== "2.0" || !isObject(m.result) || !Array.isArray(m.result.tools)) {
      failure = "tools/list returned HTTP " + res.status + " without a JSON-RPC result containing a tools array";
      break;
    }
    tools.push(...m.result.tools);
    cursor = m.result.nextCursor;
    if (!nonEmptyString(cursor)) break;
  }
  if (failure) {
    probe.findings.claude.push(finding("CLAUDE-005", "error", failure, "Implement tools/list so it returns { tools: [...] } with name, description, and inputSchema per tool."));
    return probe;
  }
  const bad = tools.filter((t) => !isObject(t) || !nonEmptyString(t.name));
  if (bad.length) {
    probe.findings.claude.push(finding("CLAUDE-005", "error", bad.length + " tool definition(s) are not objects with a name", "Give every tool a string name."));
  } else {
    probe.findings.claude.push(finding("CLAUDE-005", "pass", "tools/list returned " + tools.length + " tool definition(s)", "None."));
  }
  probe.tools = tools;
  return probe;
}

// ---------- target rules ----------

export function checkClaude(probe, { manifest } = {}) {
  const out = [];
  let u;
  try {
    u = new URL(probe.url);
  } catch {
    u = null;
  }
  if (u && u.protocol === "https:") {
    out.push(finding("CLAUDE-001", "pass", "Endpoint uses HTTPS", "None."));
  } else if (u && u.protocol === "http:" && isLocalHost(u.hostname)) {
    out.push(finding("CLAUDE-001", "pass", "Endpoint is local HTTP (" + u.hostname + "), accepted in test mode", "Serve the production endpoint over HTTPS."));
  } else {
    out.push(finding("CLAUDE-001", "error", "Endpoint does not use HTTPS: " + probe.url, "Serve the MCP endpoint over HTTPS."));
  }
  out.push(...probe.findings.claude);

  if (Array.isArray(probe.tools)) {
    const problems = [];
    probe.tools.forEach((t, i) => {
      const name = isObject(t) && nonEmptyString(t.name) ? t.name : "#" + i;
      const a = isObject(t) ? t.annotations : undefined;
      if (!isObject(a)) {
        problems.push(name + " (missing annotations)");
        return;
      }
      const missing = ANNOTATION_KEYS.filter((k) => typeof a[k] !== "boolean");
      if (missing.length) problems.push(name + " (missing or non-boolean: " + missing.join(", ") + ")");
    });
    if (problems.length) {
      out.push(finding("CLAUDE-006", "error", "Tools without complete annotations: " + problems.join("; "), "Add annotations with boolean readOnlyHint, destructiveHint, idempotentHint, and openWorldHint to every tool."));
    } else {
      out.push(finding("CLAUDE-006", "pass", "All " + probe.tools.length + " tool(s) declare the four annotation hints", "None."));
    }
  }

  // Registry server.json files carry no listing URLs; listing manifests do.
  const registryShaped = isObject(manifest) && (Array.isArray(manifest.packages) || Array.isArray(manifest.remotes));
  const hasListingKey = pickKey(manifest, PRIVACY_KEYS) !== undefined || pickKey(manifest, SUPPORT_KEYS.filter((k) => !k.startsWith("website"))) !== undefined;
  if (manifest !== undefined && (!registryShaped || hasListingKey)) {
    const privacy = pickKey(manifest, PRIVACY_KEYS);
    const support = pickKey(manifest, SUPPORT_KEYS);
    out.push(urlFinding("CLAUDE-008", "privacy policy", privacy));
    out.push(urlFinding("CLAUDE-009", "support", support));
  }
  return out;
}

function pickKey(obj, keys) {
  if (!isObject(obj)) return undefined;
  for (const k of keys) if (obj[k] !== undefined) return obj[k];
  for (const nested of ["listing", "connector", "metadata"]) {
    if (isObject(obj[nested])) {
      for (const k of keys) if (obj[nested][k] !== undefined) return obj[nested][k];
    }
  }
  return undefined;
}

function urlFinding(id, label, value) {
  if (parseHttps(value)) return finding(id, "pass", "Manifest " + label + " URL is valid HTTPS: " + value, "None.");
  return finding(
    id,
    "error",
    value === undefined ? "Manifest has no " + label + " URL" : "Manifest " + label + " URL is not valid HTTPS: " + JSON.stringify(value),
    "Add an https:// " + label + " URL to the manifest.",
  );
}

export function checkChatgpt(probe, { latencyBudgetMs = DEFAULT_LATENCY_BUDGET_MS } = {}) {
  const out = [];
  if (Array.isArray(probe.tools)) {
    const descBad = [];
    const schemaBad = [];
    const reqBad = [];
    const nameBad = [];
    probe.tools.forEach((t, i) => {
      const tool = isObject(t) ? t : {};
      const name = nonEmptyString(tool.name) ? tool.name : "#" + i;
      if (typeof tool.name !== "string" || !TOOL_NAME_RE.test(tool.name)) nameBad.push(JSON.stringify(tool.name ?? null));
      const d = tool.description;
      if (!nonEmptyString(d)) descBad.push(name + " (empty)");
      else if (d.length > 1024) descBad.push(name + " (" + d.length + " chars)");
      const s = tool.inputSchema;
      if (!isObject(s) || s.type !== "object" || !isObject(s.properties)) {
        schemaBad.push(name);
        return;
      }
      if (s.required !== undefined) {
        if (!Array.isArray(s.required)) reqBad.push(name + " (required is not an array)");
        else {
          const missing = s.required.filter((k) => !Object.prototype.hasOwnProperty.call(s.properties, k));
          if (missing.length) reqBad.push(name + " (" + missing.map((k) => JSON.stringify(k)).join(", ") + ")");
        }
      }
    });
    const n = probe.tools.length;
    out.push(descBad.length
      ? finding("CHATGPT-001", "error", "Tools with a missing or oversized description: " + descBad.join("; "), "Give every tool a description between 1 and 1024 characters.")
      : finding("CHATGPT-001", "pass", "All " + n + " tool(s) have descriptions within 1024 characters", "None."));
    out.push(schemaBad.length
      ? finding("CHATGPT-002", "error", "Tools whose inputSchema lacks type \"object\" or a properties object: " + schemaBad.join(", "), 'Set inputSchema to { "type": "object", "properties": { ... } } for every tool.')
      : finding("CHATGPT-002", "pass", "All " + n + " tool(s) have object inputSchema with properties", "None."));
    out.push(reqBad.length
      ? finding("CHATGPT-003", "error", "Tools whose required keys are missing from properties: " + reqBad.join("; "), "List only keys declared in properties inside required.")
      : finding("CHATGPT-003", "pass", "All required keys exist in properties", "None."));
    out.push(nameBad.length
      ? finding("CHATGPT-004", "error", "Tool names outside ^[a-zA-Z0-9_-]{1,64}$: " + nameBad.join(", "), "Rename tools to 1 to 64 letters, digits, underscores, or hyphens.")
      : finding("CHATGPT-004", "pass", "All tool names match ^[a-zA-Z0-9_-]{1,64}$", "None."));
  }
  if (probe.initialize && !probe.initialize.networkError) {
    const ms = probe.maxLatencyMs;
    out.push(ms <= latencyBudgetMs
      ? finding("CHATGPT-005", "pass", "Slowest MCP response took " + ms + " ms (budget " + latencyBudgetMs + " ms)", "None.")
      : finding("CHATGPT-005", "error", "Slowest MCP response took " + ms + " ms, over the " + latencyBudgetMs + " ms budget", "Return initialize and tools/list within " + latencyBudgetMs + " ms."));
  }
  return out;
}

export function checkRegistry(manifestText, { source = "server.json" } = {}) {
  const out = [];
  if (manifestText === undefined || manifestText === null) {
    out.push(finding("REG-001", "error", "No server.json manifest supplied", "Pass the manifest with --manifest <server.json> or check the server.json path directly."));
    return out;
  }
  let data;
  try {
    data = typeof manifestText === "string" ? JSON.parse(manifestText) : manifestText;
  } catch (err) {
    out.push(finding("REG-001", "error", source + " is not valid JSON: " + err.message, "Fix the JSON syntax."));
    return out;
  }
  if (!isObject(data)) {
    out.push(finding("REG-001", "error", source + " root must be a JSON object", "Use a JSON object as the server.json root."));
    return out;
  }
  out.push(finding("REG-001", "pass", source + " parses as a JSON object", "None."));

  const bytes = Buffer.byteLength(typeof manifestText === "string" ? manifestText : JSON.stringify(manifestText), "utf8");
  if (bytes > 4096) out.push(finding("REG-008", "warning", source + " is " + bytes + " bytes, above the 4096-byte registry cap", "Trim description or metadata to fit 4096 bytes."));

  if (nonEmptyString(data.name) && REGISTRY_NAME_RE.test(data.name)) {
    out.push(finding("REG-002", "pass", "name " + data.name + " uses reverse-DNS namespace", "None."));
  } else {
    out.push(finding("REG-002", "error", "name must match ^[a-z0-9-]+(\\.[a-z0-9-]+)+/[a-zA-Z0-9._-]+$, got " + JSON.stringify(data.name ?? null), "Use a reverse-DNS name such as com.example/my-server."));
  }
  if (nonEmptyString(data.version) && SEMVER_RE.test(data.version)) {
    out.push(finding("REG-003", "pass", "version " + data.version + " is semver", "None."));
  } else {
    out.push(finding("REG-003", "error", "version must be semver, got " + JSON.stringify(data.version ?? null), "Use a semantic version such as 1.0.0."));
  }
  if (nonEmptyString(data.description)) {
    out.push(finding("REG-004", "pass", "description is present", "None."));
  } else {
    out.push(finding("REG-004", "error", "description is missing or empty", "Add a short non-empty description."));
  }

  const packages = Array.isArray(data.packages) ? data.packages : [];
  const remotes = Array.isArray(data.remotes) ? data.remotes : [];
  if (packages.length + remotes.length === 0) {
    out.push(finding("REG-005", "error", "server.json declares no packages or remotes entries", "Add at least one packages entry (for stdio or container installs) or remotes entry (for hosted endpoints)."));
    return out;
  }
  out.push(finding("REG-005", "pass", packages.length + " package(s) and " + remotes.length + " remote(s) declared", "None."));

  if (packages.length) {
    const bad = [];
    packages.forEach((p, i) => {
      if (!isObject(p)) return bad.push("packages[" + i + "] is not an object");
      const type = p.registryType ?? p.registry_type ?? p.registry_name;
      if (!PACKAGE_REGISTRY_TYPES.includes(type)) bad.push("packages[" + i + "] registryType " + JSON.stringify(type ?? null));
      if (!nonEmptyString(p.identifier ?? p.name)) bad.push("packages[" + i + "] lacks identifier");
      const transport = p.transport;
      if (transport !== undefined) {
        const tt = isObject(transport) ? transport.type : transport;
        if (!PACKAGE_TRANSPORTS.includes(tt)) bad.push("packages[" + i + "] transport " + JSON.stringify(tt ?? null));
        else if (tt !== "stdio" && isObject(transport) && transport.url !== undefined && !parseHttps(transport.url) && !isLocalHttp(transport.url)) bad.push("packages[" + i + "] transport url " + JSON.stringify(transport.url));
      }
    });
    out.push(bad.length
      ? finding("REG-006", "error", "Invalid packages entries: " + bad.join("; "), "Give each package a registryType (" + PACKAGE_REGISTRY_TYPES.join(", ") + "), an identifier, and a transport type of stdio, streamable-http, or sse.")
      : finding("REG-006", "pass", "All packages entries have a valid registry type and transport", "None."));
  }
  if (remotes.length) {
    const bad = [];
    remotes.forEach((r, i) => {
      if (!isObject(r)) return bad.push("remotes[" + i + "] is not an object");
      if (!REMOTE_TRANSPORTS.includes(r.type)) bad.push("remotes[" + i + "] type " + JSON.stringify(r.type ?? null));
      if (!parseHttps(r.url) && !isLocalHttp(r.url)) bad.push("remotes[" + i + "] url " + JSON.stringify(r.url ?? null));
    });
    out.push(bad.length
      ? finding("REG-007", "error", "Invalid remotes entries: " + bad.join("; "), "Give each remote a type of streamable-http or sse and an https:// URL.")
      : finding("REG-007", "pass", "All remotes entries have a valid transport and URL", "None."));
  }
  return out;
}

function isLocalHttp(value) {
  try {
    const u = new URL(value);
    return u.protocol === "http:" && isLocalHost(u.hostname);
  } catch {
    return false;
  }
}

// ---------- input loading ----------

async function readJsonFile(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    throw new UsageError("Cannot read file " + path + ": " + (err.code || err.message));
  }
  return text;
}

// ---------- orchestration ----------

export async function runGate({ input, target = "all", manifest, timeoutMs = DEFAULT_TIMEOUT_MS, latencyBudgetMs = DEFAULT_LATENCY_BUDGET_MS } = {}) {
  if (!nonEmptyString(input)) throw new UsageError("Missing <url-or-fixture> argument");
  if (!TARGETS.includes(target)) throw new UsageError("Unknown target '" + target + "'. Use one of: " + TARGETS.join(", "));
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new UsageError("timeout must be a positive number of milliseconds");

  const isUrl = /^https?:\/\//i.test(input);
  let manifestPath = manifest;
  let manifestObj;
  let manifestText;
  let endpoint = isUrl ? input : null;
  const checks = [];

  if (!isUrl) {
    if (/^file:\/\//i.test(input)) throw new UsageError("Pass fixture paths directly, without the file:// prefix");
    const text = await readJsonFile(input);
    let data;
    try {
      data = JSON.parse(text);
    } catch (err) {
      if (target === "registry" || /\.json$/i.test(input)) {
        manifestPath = manifestPath ?? input;
        manifestText = text;
      } else {
        throw new UsageError("Fixture " + input + " is not valid JSON: " + err.message);
      }
    }
    if (data !== undefined) {
      if (isObject(data) && (nonEmptyString(data.url) || nonEmptyString(data.endpoint)) && !data.packages && !data.remotes && data.name === undefined) {
        endpoint = data.url ?? data.endpoint;
        if (data.manifest !== undefined && manifestPath === undefined) manifestObj = data.manifest;
      } else {
        manifestPath = manifestPath ?? input;
        manifestText = text;
        manifestObj = data;
      }
    }
  }

  if (manifestPath !== undefined && manifestText === undefined) {
    manifestText = await readJsonFile(manifestPath);
    try {
      manifestObj = JSON.parse(manifestText);
    } catch {
      manifestObj = undefined;
    }
  } else if (manifestObj !== undefined && manifestText === undefined) {
    manifestText = JSON.stringify(manifestObj);
  }

  const wantsClaude = target === "all" || target === "claude";
  const wantsChatgpt = target === "all" || target === "chatgpt";
  const wantsRegistry = target === "registry" || (target === "all" && manifestText !== undefined);

  let probe = null;
  if ((wantsClaude || wantsChatgpt) && endpoint) {
    try {
      new URL(endpoint);
    } catch {
      throw new UsageError("Invalid endpoint URL: " + endpoint);
    }
    probe = await probeEndpoint(endpoint, { timeoutMs });
    if (wantsClaude) checks.push(...checkClaude(probe, { manifest: manifestText !== undefined ? (manifestObj ?? {}) : undefined }));
    if (wantsChatgpt) checks.push(...checkChatgpt(probe, { latencyBudgetMs }));
  } else if ((wantsClaude || wantsChatgpt) && target !== "all") {
    throw new UsageError("Target '" + target + "' needs an MCP endpoint URL or a fixture with a url field");
  } else if (target === "all" && !endpoint && manifestText === undefined) {
    throw new UsageError("Nothing to check: supply an MCP endpoint URL, a fixture, or a server.json manifest");
  }
  if (wantsRegistry) checks.push(...checkRegistry(manifestText, { source: manifestPath ?? "server.json" }));

  const findings = checks.filter((c) => c.severity !== "pass");
  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warning").length;
  const passed = checks.length - findings.length;
  const score = checks.length ? Math.round((100 * passed) / checks.length) : 0;
  const ok = errors === 0;
  return {
    ok,
    score,
    target,
    input,
    endpoint,
    manifest: manifestPath ?? null,
    summary: { checks: checks.length, passed, errors, warnings },
    findings,
    checks,
  };
}

export function formatText(report) {
  const lines = [];
  lines.push("mcp-store-gate " + VERSION + "  target=" + report.target + "  input=" + report.input);
  for (const c of report.checks) {
    const tag = c.severity === "pass" ? "PASS" : c.severity === "warning" ? "WARN" : "FAIL";
    lines.push("  [" + tag + "] " + c.id + "  " + c.message);
    if (c.severity !== "pass") lines.push("         fix: " + c.remediation);
  }
  const s = report.summary;
  lines.push((report.ok ? "PASS" : "FAIL") + "  score " + report.score + "/100  " + s.passed + "/" + s.checks + " checks passed, " + s.errors + " error(s), " + s.warnings + " warning(s)");
  return lines.join("\n");
}

export function toJson(report) {
  const { checks, ...rest } = report;
  return rest;
}
