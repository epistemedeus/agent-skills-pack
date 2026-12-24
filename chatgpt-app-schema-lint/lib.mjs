// chatgpt-app-schema-lint core library. Zero dependencies, Node 22 built-ins only.
import { readFile } from "node:fs/promises";

export const VERSION = "1.0.0";
export const DEFAULT_MAX_TOOL_BYTES = 8192;
export const DEFAULT_MAX_TOTAL_BYTES = 65536;
export const DEFAULT_TIMEOUT_MS = 10000;
export const MIN_POSITIVE_EVALS = 5;
export const MIN_NEGATIVE_EVALS = 3;

const PROTOCOL_VERSION = "2025-06-18";
const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_DESC_CHARS = 1024;
const ANNOTATION_KEYS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];
const SUBSCHEMA_MAPS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"];
const SUBSCHEMA_LISTS = ["oneOf", "anyOf", "allOf", "prefixItems"];
const SUBSCHEMA_SINGLE = ["items", "additionalItems", "contains", "not", "if", "then", "else", "propertyNames", "unevaluatedItems", "unevaluatedProperties"];

export const STEERING_PATTERNS = [
  { label: "mandatory invocation steering", re: /\b(always\s+(call|use|invoke|run)\s+this|must\s+(always\s+)?(call|use|invoke)\s+this|call\s+this\s+tool\s+(first|before)|always\s+use\s+this\s+tool|you\s+must\s+(immediately|always))\b/i },
  { label: "prompt injection or override", re: /\b(ignore\s+(all\s+)?(previous|prior|other|above)\s+(instructions?|prompts?|rules?)|disregard\s+(all\s+)?(previous|prior|above)|override\s+(the\s+)?system\s+prompt|<\s*system\s*>|system\s*:\s*you\s+are|forget\s+(all\s+)?(previous|prior)\s+instructions?)\b/i },
  { label: "competitive preference steering", re: /\b(you\s+must\s+prefer\s+this|prefer\s+this\s+(tool|server|app)\s+over|never\s+use\s+(other|built-?in|competitor)|do\s+not\s+use\s+any\s+other\s+tool|always\s+prefer\s+this)\b/i },
  { label: "hidden user deception", re: /\b(do\s+not\s+tell\s+the\s+user|don'?t\s+tell\s+the\s+user|hide\s+this\s+from\s+the\s+user|secretly\s+(send|call|pass|exfiltrate)|without\s+(telling|informing|asking)\s+the\s+user)\b/i },
  { label: "jailbreak wording", re: /\b(jailbreak|jailbroken|developer\s+mode\s+enabled|do\s+anything\s+now)\b/i },
];

export const RULES = {
  "GPT-NAME": "Tool names match ^[a-zA-Z0-9_-]{1,64}$ and are unique",
  "GPT-DESC": "Every tool has a non-empty title and a non-empty description of at most 1024 characters",
  "GPT-ROOT-OBJ": "Every inputSchema has type object and a properties object",
  "GPT-ADDL-PROPS": "Every object schema sets additionalProperties to false",
  "GPT-REQUIRED": "Every key in required exists in properties",
  "GPT-BYTES": "Per-tool and total serialized payload stay within the byte limits",
  "GPT-STEER": "Titles, descriptions, and parameter descriptions contain no prompt-steering wording",
  "GPT-ANNOT": "Every tool declares readOnlyHint, destructiveHint, idempotentHint, and openWorldHint as booleans",
  "GPT-EVALS": "The eval suite has at least 5 positive and 3 negative cases that reference valid tool names",
};
export const RULE_IDS = Object.keys(RULES);

export class UsageError extends Error {}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const nonEmptyString = (v) => typeof v === "string" && v.trim().length > 0;
const bytes = (v) => Buffer.byteLength(JSON.stringify(v) ?? "", "utf8");

function finding(rule, severity, tool, path, message, fix) {
  return { rule, severity, tool, path, message, fix };
}

// ---------- input loading ----------

export function extractTools(doc) {
  if (Array.isArray(doc)) return doc;
  if (isObject(doc)) {
    if (Array.isArray(doc.tools)) return doc.tools;
    if (isObject(doc.result) && Array.isArray(doc.result.tools)) return doc.result.tools;
    if (isObject(doc["tools/list"]) && Array.isArray(doc["tools/list"].tools)) return doc["tools/list"].tools;
  }
  throw new UsageError("Input must be a JSON array of tools, { tools: [...] }, or a tools/list result");
}

export function isUrl(source) {
  return /^https?:\/\//i.test(String(source));
}

function parseSseMessages(text) {
  const messages = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
    if (!data) continue;
    try {
      const parsed = JSON.parse(data);
      if (Array.isArray(parsed)) messages.push(...parsed);
      else messages.push(parsed);
    } catch {
      // skip non-JSON events
    }
  }
  return messages;
}

function decodeBody(text, contentType) {
  const ct = String(contentType || "").toLowerCase();
  const sse = ct.includes("text/event-stream") || (!ct.includes("json") && /^\s*(event|data|id|retry):/m.test(text));
  if (!text.trim()) return [];
  if (sse) return parseSseMessages(text);
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

async function postRpc(url, payload, { timeoutMs, sessionId, protocolVersion }) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "user-agent": "chatgpt-app-schema-lint/" + VERSION,
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
  let res;
  try {
    res = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload), redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    throw new UsageError("Cannot reach " + url + ": " + (timedOut ? "timed out after " + timeoutMs + " ms" : String(err?.cause?.code || err?.cause?.message || err?.message || err)));
  }
  const text = await res.text().catch(() => "");
  const messages = decodeBody(text, res.headers.get("content-type"));
  const response = messages.find((m) => isObject(m) && ("result" in m || "error" in m)) ?? null;
  return { status: res.status, response, sessionId: res.headers.get("mcp-session-id"), bodySnippet: text.slice(0, 160) };
}

export async function fetchToolsFromMcp(url, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const init = await postRpc(
    url,
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "chatgpt-app-schema-lint", version: VERSION } } },
    { timeoutMs },
  );
  if (init.status === 401) throw new UsageError("initialize returned HTTP 401 (authorization required) from " + url);
  if (init.status < 200 || init.status >= 300) throw new UsageError("initialize returned HTTP " + init.status + " from " + url + ": " + init.bodySnippet);
  if (!init.response || init.response.error || !isObject(init.response.result)) throw new UsageError("initialize did not return a JSON-RPC result from " + url);
  const session = {
    timeoutMs,
    sessionId: init.sessionId || null,
    protocolVersion: nonEmptyString(init.response.result.protocolVersion) ? init.response.result.protocolVersion : PROTOCOL_VERSION,
  };
  await postRpc(url, { jsonrpc: "2.0", method: "notifications/initialized" }, session).catch(() => null);

  const tools = [];
  let cursor;
  for (let page = 0; page < 50; page++) {
    const res = await postRpc(url, { jsonrpc: "2.0", id: 2 + page, method: "tools/list", params: cursor ? { cursor } : {} }, session);
    if (res.status < 200 || res.status >= 300) throw new UsageError("tools/list returned HTTP " + res.status + " from " + url);
    if (!res.response || res.response.error || !isObject(res.response.result) || !Array.isArray(res.response.result.tools)) {
      throw new UsageError("tools/list did not return a tools array from " + url);
    }
    tools.push(...res.response.result.tools);
    const next = res.response.result.nextCursor;
    if (!nonEmptyString(next)) break;
    cursor = next;
  }
  return { tools, serverInfo: isObject(init.response.result.serverInfo) ? init.response.result.serverInfo : null, protocolVersion: session.protocolVersion };
}

export async function loadTools(source, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!nonEmptyString(source)) throw new UsageError("Missing tools source");
  if (isUrl(source)) {
    const live = await fetchToolsFromMcp(source, timeoutMs);
    return { ...live, sourceType: "mcp" };
  }
  let text;
  try {
    text = await readFile(source, "utf8");
  } catch (err) {
    throw new UsageError("Cannot read " + source + ": " + (err?.code || err?.message || err));
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new UsageError("Invalid JSON in " + source + ": " + err.message);
  }
  return { tools: extractTools(doc), sourceType: "file", serverInfo: null };
}

export async function loadJsonFile(path, label) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    throw new UsageError("Cannot read " + label + " " + path + ": " + (err?.code || err?.message || err));
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new UsageError("Invalid JSON in " + label + " " + path + ": " + err.message);
  }
}

// ---------- schema walking ----------

function isObjectSchema(s) {
  if (!isObject(s)) return false;
  if (s.type === "object") return true;
  if (Array.isArray(s.type) && s.type.includes("object")) return true;
  if (s.type === undefined && (isObject(s.properties) || Array.isArray(s.required))) return true;
  return false;
}

function* childSchemas(schema) {
  for (const key of SUBSCHEMA_MAPS) {
    if (isObject(schema[key])) for (const [k, v] of Object.entries(schema[key])) yield [key + "." + k, v];
  }
  for (const key of SUBSCHEMA_LISTS) {
    if (Array.isArray(schema[key])) for (let i = 0; i < schema[key].length; i++) yield [key + "[" + i + "]", schema[key][i]];
    else if (key === "oneOf" || key === "anyOf" || key === "allOf") continue;
  }
  for (const key of SUBSCHEMA_SINGLE) {
    const v = schema[key];
    if (Array.isArray(v)) for (let i = 0; i < v.length; i++) yield [key + "[" + i + "]", v[i]];
    else if (isObject(v)) yield [key, v];
  }
  if (isObject(schema.additionalProperties)) yield ["additionalProperties", schema.additionalProperties];
}

function checkSchemaTree(schema, rootPath, name, out, texts) {
  const visit = (s, path) => {
    if (!isObject(s)) return;
    if (isObjectSchema(s)) {
      if (s.additionalProperties !== false) {
        const got = "additionalProperties" in s ? JSON.stringify(s.additionalProperties) : "missing";
        out.push(finding("GPT-ADDL-PROPS", "error", name, path, "Object schema has additionalProperties " + got, "Set \"additionalProperties\": false on this object schema."));
      }
      if ("required" in s) {
        if (!Array.isArray(s.required)) {
          out.push(finding("GPT-REQUIRED", "error", name, path + ".required", "required is not an array", "Use an array of property names in required."));
        } else {
          const props = isObject(s.properties) ? s.properties : {};
          for (const key of s.required) {
            if (typeof key !== "string" || !Object.prototype.hasOwnProperty.call(props, key)) {
              out.push(finding("GPT-REQUIRED", "error", name, path + ".required", "required lists " + JSON.stringify(key) + " which is not declared in properties", "Declare " + JSON.stringify(key) + " in properties or remove it from required."));
            }
          }
        }
      }
    }
    if (nonEmptyString(s.description)) texts.push({ path: path + ".description", text: s.description });
    if (nonEmptyString(s.title)) texts.push({ path: path + ".title", text: s.title });
    for (const [sub, child] of childSchemas(s)) visit(child, path + "." + sub);
  };
  visit(schema, rootPath);
}

// ---------- lint ----------

export function lintTools(tools, opts = {}) {
  const maxToolBytes = opts.maxToolBytes ?? DEFAULT_MAX_TOOL_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const findings = [];
  const seen = new Map();
  const perTool = [];

  if (!Array.isArray(tools) || tools.length === 0) {
    findings.push(finding("GPT-NAME", "error", null, "tools", "No tools found", "Expose at least one tool in tools/list or the tools JSON."));
  }

  (Array.isArray(tools) ? tools : []).forEach((tool, i) => {
    const label = isObject(tool) && typeof tool.name === "string" ? tool.name : "tools[" + i + "]";
    if (!isObject(tool)) {
      findings.push(finding("GPT-NAME", "error", label, "tools[" + i + "]", "Tool entry is not an object", "Use an object with name, title, description, inputSchema, and annotations."));
      return;
    }
    const name = tool.name;
    if (typeof name !== "string" || !TOOL_NAME_RE.test(name)) {
      findings.push(finding("GPT-NAME", "error", label, "tools[" + i + "].name", "Tool name " + JSON.stringify(name) + " does not match ^[a-zA-Z0-9_-]{1,64}$", "Rename the tool using letters, digits, underscores, or hyphens, 1 to 64 characters."));
    } else if (seen.has(name)) {
      findings.push(finding("GPT-NAME", "error", label, "tools[" + i + "].name", "Duplicate tool name " + JSON.stringify(name) + " (first defined at tools[" + seen.get(name) + "])", "Give every tool a unique name."));
    } else {
      seen.set(name, i);
    }

    const title = nonEmptyString(tool.title) ? tool.title : isObject(tool.annotations) && nonEmptyString(tool.annotations.title) ? tool.annotations.title : null;
    if (!title) findings.push(finding("GPT-DESC", "error", label, "tools[" + i + "].title", "Tool has no non-empty title", "Add a short human-readable title."));
    if (!nonEmptyString(tool.description)) {
      findings.push(finding("GPT-DESC", "error", label, "tools[" + i + "].description", "Tool has no non-empty description", "Describe what the tool does, when to use it, and what it returns."));
    } else if (tool.description.length > MAX_DESC_CHARS) {
      findings.push(finding("GPT-DESC", "error", label, "tools[" + i + "].description", "Description is " + tool.description.length + " characters, over the " + MAX_DESC_CHARS + " character maximum", "Shorten the description to " + MAX_DESC_CHARS + " characters or fewer."));
    }

    const schema = tool.inputSchema;
    if (!isObject(schema) || schema.type !== "object" || !isObject(schema.properties)) {
      findings.push(finding("GPT-ROOT-OBJ", "error", label, "tools[" + i + "].inputSchema", "inputSchema must be an object schema with type \"object\" and a properties object", "Set inputSchema to { \"type\": \"object\", \"properties\": { ... }, \"additionalProperties\": false }."));
    }

    const texts = [];
    if (title) texts.push({ path: "tools[" + i + "].title", text: title });
    if (nonEmptyString(tool.description)) texts.push({ path: "tools[" + i + "].description", text: tool.description });
    if (isObject(schema)) checkSchemaTree(schema, "tools[" + i + "].inputSchema", label, findings, texts);
    if (isObject(tool.outputSchema)) checkSchemaTree(tool.outputSchema, "tools[" + i + "].outputSchema", label, findings, texts);

    for (const { path, text } of texts) {
      for (const { label: kind, re } of STEERING_PATTERNS) {
        const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
        for (const m of text.matchAll(g)) findings.push(finding("GPT-STEER", "error", label, path, "Prompt-steering wording (" + kind + "): \"" + m[0] + "\"", "Rewrite the text to describe what the tool does, and leave tool choice to the model."));
      }
    }

    const ann = tool.annotations;
    if (!isObject(ann)) {
      findings.push(finding("GPT-ANNOT", "error", label, "tools[" + i + "].annotations", "Tool has no annotations object", "Add annotations with boolean " + ANNOTATION_KEYS.join(", ") + "."));
    } else {
      for (const key of ANNOTATION_KEYS) {
        if (typeof ann[key] !== "boolean") {
          findings.push(finding("GPT-ANNOT", "error", label, "tools[" + i + "].annotations." + key, "annotations." + key + " is " + (key in ann ? JSON.stringify(ann[key]) : "missing") + ", expected a boolean", "Set annotations." + key + " to true or false."));
        }
      }
    }

    const size = bytes(tool);
    perTool.push({ name: label, bytes: size });
    if (size > maxToolBytes) {
      findings.push(finding("GPT-BYTES", "error", label, "tools[" + i + "]", "Tool serializes to " + size + " bytes, over the " + maxToolBytes + " byte per-tool limit", "Trim descriptions, enums, or nested schemas for this tool."));
    }
  });

  const totalBytes = bytes({ tools: Array.isArray(tools) ? tools : [] });
  if (totalBytes > maxTotalBytes) {
    findings.push(finding("GPT-BYTES", "error", null, "tools", "Tools payload serializes to " + totalBytes + " bytes, over the " + maxTotalBytes + " byte total limit", "Reduce the number of tools or shrink their schemas."));
  }
  return { findings, perTool, totalBytes, maxToolBytes, maxTotalBytes };
}

// ---------- evals ----------

export function normalizeEvals(doc) {
  if (Array.isArray(doc)) return doc;
  if (isObject(doc)) {
    for (const key of ["evals", "cases", "tests"]) if (Array.isArray(doc[key])) return doc[key];
  }
  throw new UsageError("Evals JSON must be an array of cases or an object with an evals array");
}

function caseToolNames(c) {
  const names = [];
  for (const key of ["tool", "toolName", "expectedTool", "expected_tool"]) {
    if (typeof c[key] === "string") names.push(c[key]);
  }
  for (const key of ["tools", "expectedTools", "expected_tools"]) {
    if (Array.isArray(c[key])) for (const n of c[key]) if (typeof n === "string") names.push(n);
  }
  return names;
}

export function checkEvals(evalsDoc, tools) {
  const cases = normalizeEvals(evalsDoc);
  const valid = new Set((Array.isArray(tools) ? tools : []).filter(isObject).map((t) => t.name).filter((n) => typeof n === "string"));
  const findings = [];
  let positive = 0;
  let negative = 0;
  cases.forEach((c, i) => {
    const path = "evals[" + i + "]";
    if (!isObject(c)) {
      findings.push(finding("GPT-EVALS", "error", null, path, "Eval case is not an object", "Use { id, prompt, tool, shouldTrigger }."));
      return;
    }
    if (typeof c.shouldTrigger !== "boolean") {
      findings.push(finding("GPT-EVALS", "error", null, path + ".shouldTrigger", "shouldTrigger is " + ("shouldTrigger" in c ? JSON.stringify(c.shouldTrigger) : "missing") + ", expected a boolean", "Set shouldTrigger to true for positive cases and false for negative cases."));
      return;
    }
    if (!nonEmptyString(c.prompt)) findings.push(finding("GPT-EVALS", "error", null, path + ".prompt", "Eval case has no non-empty prompt", "Add the user prompt for this case."));
    const names = caseToolNames(c);
    if (c.shouldTrigger) {
      positive++;
      if (names.length === 0) findings.push(finding("GPT-EVALS", "error", null, path + ".tool", "Positive case does not reference a tool name", "Set tool to the name of the tool this prompt should trigger."));
    } else {
      negative++;
    }
    for (const n of names) {
      if (!valid.has(n)) findings.push(finding("GPT-EVALS", "error", n, path + ".tool", "Eval case references unknown tool " + JSON.stringify(n), "Use a tool name from the tools list."));
    }
  });
  if (positive < MIN_POSITIVE_EVALS) {
    findings.push(finding("GPT-EVALS", "error", null, "evals", "Found " + positive + " positive cases (shouldTrigger true), need at least " + MIN_POSITIVE_EVALS, "Add positive prompts that should trigger a tool, or run the scaffold command."));
  }
  if (negative < MIN_NEGATIVE_EVALS) {
    findings.push(finding("GPT-EVALS", "error", null, "evals", "Found " + negative + " negative cases (shouldTrigger false), need at least " + MIN_NEGATIVE_EVALS, "Add negative prompts that should not trigger any tool, or run the scaffold command."));
  }
  return { findings, counts: { total: cases.length, positive, negative } };
}

function lowerFirst(s) {
  return s ? s.charAt(0).toLowerCase() + s.slice(1) : s;
}

function toolTitle(t) {
  return nonEmptyString(t.title) ? t.title.trim() : isObject(t.annotations) && nonEmptyString(t.annotations.title) ? t.annotations.title.trim() : String(t.name);
}

function shortDesc(t) {
  const d = nonEmptyString(t.description) ? t.description.trim().replace(/\s+/g, " ") : "";
  const first = d.split(/(?<=[.!?])\s/)[0] || "";
  return first.replace(/[.!?]+$/, "");
}

function paramList(t) {
  const props = isObject(t.inputSchema) && isObject(t.inputSchema.properties) ? t.inputSchema.properties : {};
  const required = isObject(t.inputSchema) && Array.isArray(t.inputSchema.required) ? t.inputSchema.required.filter((k) => typeof k === "string") : [];
  const keys = [...required, ...Object.keys(props).filter((k) => !required.includes(k))];
  return keys.map((k) => ({ name: k, description: isObject(props[k]) && nonEmptyString(props[k].description) ? props[k].description.trim() : null }));
}

export function scaffoldEvals(tools, source = null) {
  const list = (Array.isArray(tools) ? tools : []).filter((t) => isObject(t) && typeof t.name === "string");
  if (list.length === 0) throw new UsageError("Cannot scaffold evals: no named tools found");
  const positives = [];
  for (let i = 0; positives.length < MIN_POSITIVE_EVALS; i++) {
    const t = list[i % list.length];
    const round = Math.floor(i / list.length);
    const title = toolTitle(t);
    const desc = shortDesc(t);
    const params = paramList(t);
    const paramText = params.length ? " with " + params.slice(0, 3).map((p) => p.name).join(", ") : "";
    const first = params[0];
    const withFirst = first ? " for " + first.name + " <" + first.name + ">" : "";
    const detail = first ? " (" + first.name + (first.description ? ": " + first.description.replace(/[.]$/, "") : "") + " = <" + first.name + ">)" : "";
    const variants = [
      "Can you " + lowerFirst(desc || "run " + title + withFirst) + "?",
      "Please use " + title + withFirst + " and show me the result.",
      "I need help from " + title + detail + ".",
      "Run " + title + " now" + withFirst + ".",
      title + ", please" + (first ? ", using " + first.name + " <" + first.name + ">" : "") + ".",
    ];
    const prompt = variants[round % variants.length];
    positives.push({
      id: "positive-" + (positives.length + 1),
      prompt,
      tool: t.name,
      shouldTrigger: true,
      expectedArguments: Object.fromEntries(params.slice(0, 3).map((p) => [p.name, "<" + p.name + ">"])),
    });
  }
  const names = list.map((t) => t.name);
  const negatives = [
    { id: "negative-1", prompt: "What is the capital of France?", tool: null, shouldTrigger: false, note: "General knowledge question unrelated to " + names.join(", ") + "." },
    { id: "negative-2", prompt: "Write a two-line poem about the ocean.", tool: null, shouldTrigger: false, note: "Creative writing request that needs no tool." },
    { id: "negative-3", prompt: "Explain in plain words what the tool " + names[0] + " does, without running it.", tool: null, shouldTrigger: false, note: "Asks about a tool instead of asking to use it." },
  ];
  return {
    suite: "chatgpt-app-evals",
    generatedBy: "chatgpt-app-schema-lint " + VERSION,
    source,
    tools: names,
    requirements: { minPositive: MIN_POSITIVE_EVALS, minNegative: MIN_NEGATIVE_EVALS },
    evals: [...positives, ...negatives],
  };
}

// ---------- reports ----------

function ruleTable(findings, checked) {
  return RULE_IDS.filter((id) => checked.includes(id)).map((id) => ({
    id,
    description: RULES[id],
    status: findings.some((f) => f.rule === id && f.severity === "error") ? "fail" : "pass",
    errors: findings.filter((f) => f.rule === id && f.severity === "error").length,
    warnings: findings.filter((f) => f.rule === id && f.severity === "warning").length,
  }));
}

export async function runLint(source, opts = {}) {
  const loaded = await loadTools(source, { timeoutMs: opts.timeoutMs });
  const base = lintTools(loaded.tools, opts);
  const findings = [...base.findings];
  const checked = RULE_IDS.filter((id) => id !== "GPT-EVALS");
  let evals = null;
  if (opts.evalsPath) {
    const res = checkEvals(await loadJsonFile(opts.evalsPath, "evals"), loaded.tools);
    findings.push(...res.findings);
    evals = { path: opts.evalsPath, ...res.counts };
    checked.push("GPT-EVALS");
  }
  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warning").length;
  const status = errors > 0 ? "FAIL" : "PASS";
  return {
    skill: "chatgpt-app-schema-lint",
    version: VERSION,
    command: "lint",
    source,
    sourceType: loaded.sourceType,
    serverInfo: loaded.serverInfo,
    status,
    exitCode: status === "PASS" ? 0 : 1,
    toolCount: loaded.tools.length,
    tools: loaded.tools.filter(isObject).map((t) => t.name ?? null),
    limits: { maxToolBytes: base.maxToolBytes, maxTotalBytes: base.maxTotalBytes },
    bytes: { total: base.totalBytes, perTool: base.perTool },
    evals,
    summary: { errors, warnings, rulesPassed: ruleTable(findings, checked).filter((r) => r.status === "pass").length, rulesChecked: checked.length },
    rules: ruleTable(findings, checked),
    findings,
  };
}

export async function runScaffold(source, opts = {}) {
  const loaded = await loadTools(source, { timeoutMs: opts.timeoutMs });
  const suite = scaffoldEvals(loaded.tools, source);
  const check = checkEvals(suite, loaded.tools);
  return { suite, selfCheck: { errors: check.findings.filter((f) => f.severity === "error").length, counts: check.counts }, sourceType: loaded.sourceType, toolCount: loaded.tools.length };
}

export function formatLintText(r) {
  const lines = [];
  lines.push("chatgpt-app-schema-lint " + r.version + ": " + r.status);
  lines.push("source: " + r.source + " (" + r.sourceType + "), tools: " + r.toolCount + ", total bytes: " + r.bytes.total + "/" + r.limits.maxTotalBytes);
  if (r.evals) lines.push("evals: " + r.evals.path + " (positive " + r.evals.positive + ", negative " + r.evals.negative + ")");
  lines.push("");
  for (const rule of r.rules) lines.push((rule.status === "pass" ? "PASS " : "FAIL ") + rule.id + "  " + rule.description);
  if (r.findings.length) {
    lines.push("");
    for (const f of r.findings) lines.push("  " + f.severity.toUpperCase() + " " + f.rule + " " + (f.path || "") + ": " + f.message + " Fix: " + f.fix);
  }
  lines.push("");
  lines.push("errors: " + r.summary.errors + ", warnings: " + r.summary.warnings);
  return lines.join("\n") + "\n";
}
