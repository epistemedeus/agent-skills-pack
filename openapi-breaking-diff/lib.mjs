// openapi-breaking-diff library: semantic OpenAPI 3.x breaking-change detection.
// Zero dependencies. Node 22 built-ins only.
import { readFile } from "node:fs/promises";
import { extname } from "node:path";

export const VERSION = "1.0.0";

export class UsageError extends Error {}

export const RULES = {
  "OAPI-PATH-REMOVED": "breaking",
  "OAPI-OP-REMOVED": "breaking",
  "OAPI-PARAM-REQUIRED-ADDED": "breaking",
  "OAPI-PARAM-REMOVED": "warning",
  "OAPI-PARAM-TYPE-CHANGED": "breaking",
  "OAPI-REQ-REQUIRED-ADDED": "breaking",
  "OAPI-REQ-TYPE-CHANGED": "breaking",
  "OAPI-RES-REMOVED": "breaking",
  "OAPI-RES-FIELD-REMOVED": "breaking",
  "OAPI-RES-TYPE-CHANGED": "breaking",
  "OAPI-AUTH-TIGHTENED": "breaking",
  "OAPI-SPEC-VERSION-CHANGED": "warning",
  "OAPI-PATH-ADDED": "info",
  "OAPI-OP-ADDED": "info",
  "OAPI-PARAM-OPTIONAL-ADDED": "info",
  "OAPI-PARAM-RELAXED": "info",
  "OAPI-PARAM-ENUM-WIDENED": "info",
  "OAPI-REQ-OPTIONAL-ADDED": "info",
  "OAPI-REQ-FIELD-ADDED": "info",
  "OAPI-REQ-FIELD-REMOVED": "info",
  "OAPI-REQ-RELAXED": "info",
  "OAPI-REQ-ENUM-WIDENED": "info",
  "OAPI-RES-ADDED": "info",
  "OAPI-RES-FIELD-ADDED": "info",
  "OAPI-RES-ENUM-CHANGED": "info",
  "OAPI-AUTH-RELAXED": "info",
};

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
const MAX_DEPTH = 64;

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const show = (v) => JSON.stringify(v);

// ---------------------------------------------------------------------------
// Loading: JSON and a YAML subset parser (block maps, block lists, flow
// collections, quoted and plain scalars, block scalars, comments).
// ---------------------------------------------------------------------------

export async function loadSpec(file) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    throw new UsageError("cannot read " + file + ": " + err.code);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const ext = extname(file).toLowerCase();
  let doc;
  const trimmed = text.trimStart();
  const looksJson = trimmed.startsWith("{") || trimmed.startsWith("[");
  try {
    if (ext === ".yaml" || ext === ".yml" || (!looksJson && ext !== ".json")) {
      doc = parseYaml(text);
    } else {
      doc = JSON.parse(text);
    }
  } catch (err) {
    if (err instanceof UsageError) throw err;
    throw new UsageError("cannot parse " + file + ": " + err.message);
  }
  if (!isObj(doc)) throw new UsageError(file + " is not an OpenAPI document (expected an object)");
  if (typeof doc.openapi === "string" && !doc.openapi.startsWith("3.")) {
    throw new UsageError(file + " declares openapi " + doc.openapi + "; this tool reads OpenAPI 3.x");
  }
  if (doc.swagger !== undefined) {
    throw new UsageError(file + " is a Swagger " + doc.swagger + " document; convert it to OpenAPI 3.x first");
  }
  if (!isObj(doc.paths) && !isObj(doc.webhooks)) {
    throw new UsageError(file + " has no paths object");
  }
  return doc;
}

function stripComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q === '"') {
      if (c === "\\") i++;
      else if (c === '"') q = null;
    } else if (q === "'") {
      if (c === "'" && line[i + 1] === "'") i++;
      else if (c === "'") q = null;
    } else if (c === '"' || c === "'") {
      if (i === 0 || /[\s:,\[\{-]/.test(line[i - 1])) q = c;
    } else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteDouble(s) {
  try {
    return JSON.parse(s);
  } catch {
    return s.slice(1, -1).replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
}

function plainScalar(s) {
  const t = s.trim();
  if (t === "" || t === "~" || t === "null" || t === "Null" || t === "NULL") return null;
  if (t === "true" || t === "True" || t === "TRUE") return true;
  if (t === "false" || t === "False" || t === "FALSE") return false;
  if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t) || /^0x[0-9a-fA-F]+$/.test(t)) return Number(t);
  if (t === ".inf" || t === "-.inf" || t === ".nan") return null;
  return t;
}

function parseScalarToken(s) {
  const t = s.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) return unquoteDouble(t);
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) return t.slice(1, -1).replace(/''/g, "'");
  return plainScalar(t);
}

// Split a flow collection body on top-level commas.
function splitFlow(body) {
  const parts = [];
  let depth = 0;
  let q = null;
  let cur = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (q) {
      cur += c;
      if (q === '"' && c === "\\") { cur += body[++i] ?? ""; }
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === "[" || c === "{") depth++;
    if (c === "]" || c === "}") depth--;
    if (c === "," && depth === 0) { parts.push(cur); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim() !== "") parts.push(cur);
  return parts;
}

function flowColon(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (q === '"' && c === "\\") i++;
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === ":" && (i + 1 === s.length || /[\s\[\{]/.test(s[i + 1]))) return i;
  }
  return -1;
}

function parseFlow(s) {
  const t = s.trim();
  if (t.startsWith("[")) {
    if (!t.endsWith("]")) throw new Error("unterminated flow sequence: " + t);
    return splitFlow(t.slice(1, -1)).map(parseFlow);
  }
  if (t.startsWith("{")) {
    if (!t.endsWith("}")) throw new Error("unterminated flow mapping: " + t);
    const out = {};
    for (const part of splitFlow(t.slice(1, -1))) {
      const idx = flowColon(part);
      if (idx < 0) { out[String(parseScalarToken(part))] = null; continue; }
      out[String(parseScalarToken(part.slice(0, idx)))] = parseFlow(part.slice(idx + 1));
    }
    return out;
  }
  return parseScalarToken(t);
}

// Find the colon that separates a block key from its value.
function keyColon(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (q === '"' && c === "\\") i++;
      else if (c === q) q = null;
      continue;
    }
    if ((c === '"' || c === "'") && i === 0) { q = c; continue; }
    if ((c === "[" || c === "{") && i === 0) return -1;
    if (c === ":" && (i + 1 === s.length || /\s/.test(s[i + 1]))) return i;
  }
  return -1;
}

export function parseYaml(text) {
  const raw = text.split(/\r?\n/);
  const lines = [];
  for (let n = 0; n < raw.length; n++) {
    const line = raw[n];
    if (/^\s*(---|\.\.\.)\s*$/.test(line)) continue;
    if (/^\s*%/.test(line)) continue;
    if (/^\s*#/.test(line) || line.trim() === "") { lines.push({ n, raw: line, blank: true, indent: 0, text: "" }); continue; }
    const indent = line.match(/^ */)[0].length;
    if (/^\t/.test(line.slice(indent)) || /^ *\t/.test(line)) throw new Error("tab indentation at line " + (n + 1));
    lines.push({ n, raw: line, blank: false, indent, text: stripComment(line.slice(indent)).trimEnd() });
  }

  let pos = 0;
  const skipBlank = () => { while (pos < lines.length && lines[pos].blank) pos++; };

  function blockScalar(header, parentIndent) {
    const style = header[0];
    const chomp = header.includes("-") ? "strip" : header.includes("+") ? "keep" : "clip";
    const collected = [];
    let blockIndent = null;
    while (pos < lines.length) {
      const l = lines[pos];
      if (l.blank) {
        if (l.raw.trim() === "") { collected.push(""); pos++; continue; }
      }
      const ind = l.raw.match(/^ */)[0].length;
      if (l.raw.trim() !== "" && ind <= parentIndent) break;
      if (blockIndent === null && l.raw.trim() !== "") blockIndent = ind;
      collected.push(l.raw.slice(blockIndent ?? ind));
      pos++;
    }
    let body;
    if (style === "|") body = collected.join("\n");
    else {
      body = "";
      for (let i = 0; i < collected.length; i++) {
        const cur = collected[i];
        if (i === 0) { body = cur; continue; }
        const prev = collected[i - 1];
        if (cur === "" || prev === "") body += "\n" + cur;
        else if (/^\s/.test(cur) || /^\s/.test(prev)) body += "\n" + cur;
        else body += " " + cur;
      }
    }
    body = body.replace(/\n+$/, (m) => (chomp === "keep" ? m : ""));
    if (chomp === "strip") return body.replace(/\n+$/, "");
    return body === "" ? "" : body + (chomp === "keep" ? "\n" : "\n");
  }

  function parseNode(minIndent) {
    skipBlank();
    if (pos >= lines.length) return null;
    const l = lines[pos];
    if (l.indent < minIndent) return null;
    if (l.text === "-" || l.text.startsWith("- ")) return parseSeq(l.indent);
    return parseMap(l.indent);
  }

  function parseValueInline(rest, indent) {
    const r = rest.trim();
    if (r === "") return undefined;
    if (/^[|>][-+]?\d*$|^[|>]\d*[-+]?$/.test(r)) return blockScalar(r, indent);
    if (r.startsWith("[") || r.startsWith("{")) return parseFlow(collectFlow(r, indent));
    if (r.startsWith("&") || r.startsWith("*") || r.startsWith("!")) {
      const stripped = r.replace(/^(&\S+|!\S*)\s*/, "").replace(/^(&\S+|!\S*)\s*/, "");
      if (stripped.startsWith("*") || stripped === "") return stripped.startsWith("*") ? null : null;
      return parseValueInline(stripped, indent);
    }
    return parseScalarToken(r);
  }

  // Flow collections may span lines; join until brackets balance.
  function collectFlow(first, indent) {
    let s = first;
    const balanced = (x) => {
      let d = 0, q = null;
      for (let i = 0; i < x.length; i++) {
        const c = x[i];
        if (q) { if (q === '"' && c === "\\") i++; else if (c === q) q = null; continue; }
        if (c === '"' || c === "'") { q = c; continue; }
        if (c === "[" || c === "{") d++;
        if (c === "]" || c === "}") d--;
      }
      return d <= 0;
    };
    while (!balanced(s) && pos + 1 < lines.length) {
      pos++;
      s += " " + (lines[pos].blank ? "" : lines[pos].text);
    }
    return s;
  }

  function nestedOrNull(indent) {
    skipBlank();
    if (pos < lines.length && !lines[pos].blank && lines[pos].indent > indent) return parseNode(indent + 1);
    // A sequence may sit at the same indent as its key.
    if (pos < lines.length && lines[pos].indent === indent && (lines[pos].text === "-" || lines[pos].text.startsWith("- "))) return parseSeq(indent);
    return null;
  }

  function parseMap(indent) {
    const out = {};
    for (;;) {
      skipBlank();
      if (pos >= lines.length) break;
      const l = lines[pos];
      if (l.indent < indent) break;
      if (l.indent > indent) throw new Error("unexpected indentation at line " + (l.n + 1));
      if (l.text === "-" || l.text.startsWith("- ")) break;
      const idx = keyColon(l.text);
      if (idx < 0) {
        if (l.text.startsWith("[") || l.text.startsWith("{")) return parseFlow(l.text);
        throw new Error("expected 'key: value' at line " + (l.n + 1) + ": " + l.text);
      }
      const key = String(parseScalarToken(l.text.slice(0, idx)));
      const rest = l.text.slice(idx + 1);
      pos++;
      const inline = parseValueInline(rest, indent);
      out[key] = inline === undefined ? nestedOrNull(indent) : inline;
    }
    return out;
  }

  function parseSeq(indent) {
    const out = [];
    for (;;) {
      skipBlank();
      if (pos >= lines.length) break;
      const l = lines[pos];
      if (l.indent < indent) break;
      if (l.indent > indent) throw new Error("unexpected indentation at line " + (l.n + 1));
      if (!(l.text === "-" || l.text.startsWith("- "))) break;
      const rest = l.text === "-" ? "" : l.text.slice(2).trim();
      pos++;
      if (rest === "") { out.push(nestedOrNull(indent)); continue; }
      const idx = keyColon(rest);
      if (idx >= 0 && !rest.startsWith("[") && !rest.startsWith("{")) {
        // Inline first key of a mapping item: rewrite as a virtual map line.
        const itemIndent = indent + 2;
        lines.splice(pos, 0, { n: l.n, raw: " ".repeat(itemIndent) + rest, blank: false, indent: itemIndent, text: rest });
        out.push(parseMap(itemIndent));
        continue;
      }
      if ((rest === "-" || rest.startsWith("- "))) {
        const itemIndent = indent + 2;
        lines.splice(pos, 0, { n: l.n, raw: " ".repeat(itemIndent) + rest, blank: false, indent: itemIndent, text: rest });
        out.push(parseSeq(itemIndent));
        continue;
      }
      out.push(parseValueInline(rest, indent));
    }
    return out;
  }

  skipBlank();
  if (pos >= lines.length) return null;
  const first = lines[pos];
  if (first.text.startsWith("{") || first.text.startsWith("[")) { const v = parseFlow(collectFlow(first.text, 0)); return v; }
  return parseNode(0);
}

// ---------------------------------------------------------------------------
// $ref resolution
// ---------------------------------------------------------------------------

function decodePointer(ref) {
  return ref
    .slice(2)
    .split("/")
    .map((p) => decodeURIComponent(p).replace(/~1/g, "/").replace(/~0/g, "~"));
}

export function resolveRef(doc, node, seen = new Set()) {
  let cur = node;
  const chain = new Set(seen);
  while (isObj(cur) && typeof cur.$ref === "string") {
    const ref = cur.$ref;
    if (!ref.startsWith("#/")) return cur; // external refs are compared by identity
    if (chain.has(ref)) return {}; // cycle: stop descending
    chain.add(ref);
    let target = doc;
    for (const part of decodePointer(ref)) {
      if (target === null || typeof target !== "object" || !(part in target)) { target = undefined; break; }
      target = target[part];
    }
    if (target === undefined) return cur;
    const siblings = { ...cur };
    delete siblings.$ref;
    cur = Object.keys(siblings).length && isObj(target) ? { ...target, ...siblings } : target;
  }
  return cur;
}

// ---------------------------------------------------------------------------
// Schema helpers
// ---------------------------------------------------------------------------

function normSchema(doc, s, seen) {
  let r = resolveRef(doc, s, seen);
  if (r === true || r === undefined || r === null) return {};
  if (r === false) return { not: true };
  if (!isObj(r)) return {};
  if (Array.isArray(r.allOf)) {
    const merged = { ...r };
    delete merged.allOf;
    merged.properties = { ...(r.properties || {}) };
    merged.required = [...(r.required || [])];
    const nextSeen = new Set(seen);
    if (typeof s?.$ref === "string") nextSeen.add(s.$ref);
    for (const part of r.allOf) {
      const p = normSchema(doc, part, nextSeen);
      Object.assign(merged.properties, p.properties || {});
      merged.required.push(...(p.required || []));
      for (const k of ["type", "items", "enum", "nullable", "additionalProperties", "oneOf", "anyOf"]) {
        if (merged[k] === undefined && p[k] !== undefined) merged[k] = p[k];
      }
    }
    r = merged;
  }
  return r;
}

function typeSet(s) {
  let types = [];
  if (typeof s.type === "string") types = [s.type];
  else if (Array.isArray(s.type)) types = s.type.filter((t) => typeof t === "string");
  let nullable = s.nullable === true;
  if (types.includes("null")) { nullable = true; types = types.filter((t) => t !== "null"); }
  return { types: [...new Set(types)].sort(), nullable, declared: types.length > 0 };
}

function enumOf(s) {
  if (Array.isArray(s.enum)) return s.enum;
  if (s.const !== undefined) return [s.const];
  return null;
}

function isSubset(a, b) {
  return a.every((x) => b.some((y) => same(x, y)));
}

function childSeen(seen, node) {
  const next = new Set(seen);
  if (isObj(node) && typeof node.$ref === "string") next.add(node.$ref);
  return next;
}

// direction: "request" (client sends) or "response" (client reads)
function compareSchema(ctx, baseNode, headNode, direction, loc, depth, seenB, seenH) {
  if (depth > MAX_DEPTH) return;
  const b = normSchema(ctx.base, baseNode, seenB);
  const h = normSchema(ctx.head, headNode, seenH);
  const nb = childSeen(seenB, baseNode);
  const nh = childSeen(seenH, headNode);

  const tb = typeSet(b);
  const th = typeSet(h);
  const typeId = direction === "request" ? "OAPI-REQ-TYPE-CHANGED" : "OAPI-RES-TYPE-CHANGED";

  if (tb.declared && th.declared && !same(tb.types, th.types)) {
    ctx.add(typeId, "breaking", loc, "type changed from " + tb.types.join("|") + " to " + th.types.join("|"));
  } else if (tb.declared !== th.declared) {
    if (direction === "request" && !tb.declared && th.declared) {
      ctx.add(typeId, "breaking", loc, "type narrowed from any to " + th.types.join("|"));
    }
  }
  if (b.format !== h.format && b.format !== undefined && h.format !== undefined) {
    ctx.add(typeId, "breaking", loc, "format changed from " + b.format + " to " + h.format);
  }
  if (direction === "response" && !tb.nullable && th.nullable) {
    ctx.add("OAPI-RES-TYPE-CHANGED", "breaking", loc, "nullable widened: value may now be null");
  }
  if (direction === "request" && tb.nullable && !th.nullable) {
    ctx.add("OAPI-REQ-TYPE-CHANGED", "breaking", loc, "null no longer accepted");
  }

  const eb = enumOf(b);
  const eh = enumOf(h);
  if (direction === "request") {
    if (eh && (!eb || !isSubset(eb, eh))) {
      const removed = eb ? eb.filter((x) => !eh.some((y) => same(x, y))) : [];
      ctx.add(loc.startsWith("parameter") ? "OAPI-PARAM-TYPE-CHANGED" : "OAPI-REQ-TYPE-CHANGED", "breaking", loc,
        eb ? "enum narrowed, removed " + removed.map(show).join(", ") : "enum added, accepted values narrowed to " + eh.map(show).join(", "));
    } else if (eb && !eh) {
      ctx.add(loc.startsWith("parameter") ? "OAPI-PARAM-ENUM-WIDENED" : "OAPI-REQ-ENUM-WIDENED", "info", loc, "enum constraint removed");
    } else if (eb && eh && eh.length > eb.length) {
      ctx.add(loc.startsWith("parameter") ? "OAPI-PARAM-ENUM-WIDENED" : "OAPI-REQ-ENUM-WIDENED", "info", loc, "enum widened");
    }
  } else if ((eb || eh) && !same(eb, eh)) {
    ctx.add("OAPI-RES-ENUM-CHANGED", "info", loc, "response enum changed");
  }

  // Object properties
  const bp = isObj(b.properties) ? b.properties : {};
  const hp = isObj(h.properties) ? h.properties : {};
  const breq = new Set(Array.isArray(b.required) ? b.required : []);
  const hreq = new Set(Array.isArray(h.required) ? h.required : []);
  for (const name of Object.keys(bp)) {
    const pl = loc + "." + name;
    if (!(name in hp)) {
      if (direction === "response") ctx.add("OAPI-RES-FIELD-REMOVED", "breaking", pl, "response field " + name + " removed");
      else ctx.add("OAPI-REQ-FIELD-REMOVED", "info", pl, "request field " + name + " removed (ignored by servers that reject unknown fields only if additionalProperties is false)");
      continue;
    }
    if (direction === "request" && !breq.has(name) && hreq.has(name)) {
      ctx.add("OAPI-REQ-REQUIRED-ADDED", "breaking", pl, "request field " + name + " became required");
    }
    if (direction === "request" && breq.has(name) && !hreq.has(name)) {
      ctx.add("OAPI-REQ-RELAXED", "info", pl, "request field " + name + " is now optional");
    }
    compareSchema(ctx, bp[name], hp[name], direction, pl, depth + 1, nb, nh);
  }
  for (const name of Object.keys(hp)) {
    if (name in bp) continue;
    const pl = loc + "." + name;
    if (direction === "request") {
      if (hreq.has(name)) ctx.add("OAPI-REQ-REQUIRED-ADDED", "breaking", pl, "new required request field " + name);
      else ctx.add("OAPI-REQ-FIELD-ADDED", "info", pl, "new optional request field " + name);
    } else {
      ctx.add("OAPI-RES-FIELD-ADDED", "info", pl, "new response field " + name);
    }
  }
  if (direction === "request") {
    for (const name of hreq) {
      if (!breq.has(name) && !(name in hp) && !(name in bp)) {
        ctx.add("OAPI-REQ-REQUIRED-ADDED", "breaking", loc + "." + name, "new required request field " + name);
      }
    }
  }

  // Array items
  if (b.items !== undefined && h.items !== undefined) {
    if (Array.isArray(b.items) || Array.isArray(h.items)) {
      const bi = Array.isArray(b.items) ? b.items : [];
      const hi = Array.isArray(h.items) ? h.items : [];
      for (let i = 0; i < Math.min(bi.length, hi.length); i++) {
        compareSchema(ctx, bi[i], hi[i], direction, loc + "[" + i + "]", depth + 1, nb, nh);
      }
    } else {
      compareSchema(ctx, b.items, h.items, direction, loc + "[]", depth + 1, nb, nh);
    }
  }

  // additionalProperties as schema
  if (isObj(b.additionalProperties) && isObj(h.additionalProperties)) {
    compareSchema(ctx, b.additionalProperties, h.additionalProperties, direction, loc + ".*", depth + 1, nb, nh);
  }

  // oneOf / anyOf variants: compare by position when counts match
  for (const key of ["oneOf", "anyOf"]) {
    if (Array.isArray(b[key]) && Array.isArray(h[key]) && b[key].length === h[key].length) {
      for (let i = 0; i < b[key].length; i++) {
        compareSchema(ctx, b[key][i], h[key][i], direction, loc + "." + key + "[" + i + "]", depth + 1, nb, nh);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Parameters, bodies, responses, security
// ---------------------------------------------------------------------------

function paramKey(p) {
  const where = p.in || "";
  const name = where === "header" ? String(p.name).toLowerCase() : String(p.name);
  return where + ":" + name;
}

function collectParams(doc, pathItem, op) {
  const map = new Map();
  for (const list of [pathItem.parameters, op.parameters]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const p = resolveRef(doc, raw);
      if (!isObj(p) || p.name === undefined) continue;
      map.set(paramKey(p), p);
    }
  }
  return map;
}

function paramRequired(p) {
  return p.in === "path" ? true : p.required === true;
}

function paramSchema(doc, p) {
  if (p.schema !== undefined) return p.schema;
  if (isObj(p.content)) {
    const first = Object.values(p.content)[0];
    if (isObj(first)) return first.schema;
  }
  return undefined;
}

function jsonContent(doc, container) {
  const c = resolveRef(doc, container);
  if (!isObj(c) || !isObj(c.content)) return null;
  const keys = Object.keys(c.content);
  const key = keys.find((k) => k === "application/json") || keys.find((k) => /\+json\b|^application\/json\b/.test(k)) || keys.find((k) => /json/.test(k));
  if (!key) return null;
  const media = c.content[key];
  return isObj(media) ? { key, schema: media.schema } : null;
}

function allowsAnonymous(sec) {
  if (sec === undefined || sec === null) return true;
  if (!Array.isArray(sec)) return true;
  if (sec.length === 0) return true;
  return sec.some((req) => isObj(req) && Object.keys(req).length === 0);
}

function effectiveSecurity(doc, op) {
  if (Object.prototype.hasOwnProperty.call(op, "security")) return op.security;
  return doc.security;
}

function is2xx(code) {
  return /^2(\d\d|XX)$/i.test(code);
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

function pathEntries(doc) {
  const out = new Map();
  if (isObj(doc.paths)) for (const [k, v] of Object.entries(doc.paths)) if (!k.startsWith("x-")) out.set(k, v);
  if (isObj(doc.webhooks)) for (const [k, v] of Object.entries(doc.webhooks)) out.set("webhook:" + k, v);
  return out;
}

export function diffSpecs(base, head, opts = {}) {
  const changes = [];
  const ctxBase = { base, head };

  if (typeof base.openapi === "string" && typeof head.openapi === "string" && base.openapi.split(".")[0] !== head.openapi.split(".")[0]) {
    changes.push({ id: "OAPI-SPEC-VERSION-CHANGED", severity: "warning", path: null, method: null, location: "openapi", message: "OpenAPI version changed from " + base.openapi + " to " + head.openapi });
  }

  const bp = pathEntries(base);
  const hp = pathEntries(head);

  for (const [p, bRaw] of bp) {
    if (!hp.has(p)) {
      changes.push({ id: "OAPI-PATH-REMOVED", severity: "breaking", path: p, method: null, location: "paths." + p, message: "path " + p + " removed" });
      continue;
    }
    const bItem = resolveRef(base, bRaw) || {};
    const hItem = resolveRef(head, hp.get(p)) || {};
    for (const m of METHODS) {
      if (!isObj(bItem[m])) continue;
      if (!isObj(hItem[m])) {
        changes.push({ id: "OAPI-OP-REMOVED", severity: "breaking", path: p, method: m.toUpperCase(), location: "paths." + p + "." + m, message: m.toUpperCase() + " " + p + " removed" });
        continue;
      }
      diffOperation({ ...ctxBase, changes, path: p, method: m.toUpperCase() }, bItem, hItem, bItem[m], hItem[m]);
    }
    for (const m of METHODS) {
      if (isObj(hItem[m]) && !isObj(bItem[m])) {
        changes.push({ id: "OAPI-OP-ADDED", severity: "info", path: p, method: m.toUpperCase(), location: "paths." + p + "." + m, message: m.toUpperCase() + " " + p + " added" });
      }
    }
  }
  for (const p of hp.keys()) {
    if (!bp.has(p)) changes.push({ id: "OAPI-PATH-ADDED", severity: "info", path: p, method: null, location: "paths." + p, message: "path " + p + " added" });
  }

  const breakingCount = changes.filter((c) => c.severity === "breaking").length;
  const warningCount = changes.filter((c) => c.severity === "warning").length;
  const nonBreakingCount = changes.filter((c) => c.severity === "info").length;
  const failOnWarn = opts.failOnWarn === true;
  const ok = breakingCount === 0 && (!failOnWarn || warningCount === 0);
  return {
    ok,
    base: opts.baseName ?? null,
    head: opts.headName ?? null,
    breakingCount,
    warningCount,
    nonBreakingCount,
    failOnWarn,
    changes,
  };
}

function diffOperation(ctx, bItem, hItem, bOp, hOp) {
  const { base, head, path, method } = ctx;
  const add = (id, severity, location, message) => ctx.changes.push({ id, severity, path, method, location, message });
  const sctx = { base, head, add };

  // Parameters
  const bParams = collectParams(base, bItem, bOp);
  const hParams = collectParams(head, hItem, hOp);
  for (const [k, b] of bParams) {
    const label = "parameter." + (b.in || "?") + "." + b.name;
    if (!hParams.has(k)) {
      if (b.in === "path") add("OAPI-PARAM-REMOVED", "breaking", label, "path parameter " + b.name + " removed");
      else add("OAPI-PARAM-REMOVED", "warning", label, (b.in || "") + " parameter " + b.name + " removed");
      continue;
    }
    const h = hParams.get(k);
    if (!paramRequired(b) && paramRequired(h)) add("OAPI-PARAM-REQUIRED-ADDED", "breaking", label, "parameter " + b.name + " became required");
    if (paramRequired(b) && !paramRequired(h)) add("OAPI-PARAM-RELAXED", "info", label, "parameter " + b.name + " is now optional");
    const bs = paramSchema(base, b);
    const hs = paramSchema(head, h);
    if (bs !== undefined && hs !== undefined) {
      compareSchema({ base, head, add: (id, sev, loc, msg) => add(id === "OAPI-REQ-TYPE-CHANGED" ? "OAPI-PARAM-TYPE-CHANGED" : id, sev, loc, msg) }, bs, hs, "request", "parameter." + b.name, 0, new Set(), new Set());
    }
  }
  for (const [k, h] of hParams) {
    if (bParams.has(k)) continue;
    const label = "parameter." + (h.in || "?") + "." + h.name;
    if (paramRequired(h)) add("OAPI-PARAM-REQUIRED-ADDED", "breaking", label, "new required " + (h.in || "") + " parameter " + h.name);
    else add("OAPI-PARAM-OPTIONAL-ADDED", "info", label, "new optional " + (h.in || "") + " parameter " + h.name);
  }

  // Request body
  const bBodyRaw = bOp.requestBody;
  const hBodyRaw = hOp.requestBody;
  const bBody = bBodyRaw !== undefined ? resolveRef(base, bBodyRaw) : undefined;
  const hBody = hBodyRaw !== undefined ? resolveRef(head, hBodyRaw) : undefined;
  if (isObj(hBody)) {
    const hReq = hBody.required === true;
    if (!isObj(bBody)) {
      if (hReq) add("OAPI-REQ-REQUIRED-ADDED", "breaking", "requestBody", "new required requestBody");
      else add("OAPI-REQ-OPTIONAL-ADDED", "info", "requestBody", "new optional requestBody");
    } else {
      if (bBody.required !== true && hReq) add("OAPI-REQ-REQUIRED-ADDED", "breaking", "requestBody", "requestBody became required");
      if (bBody.required === true && !hReq) add("OAPI-REQ-RELAXED", "info", "requestBody", "requestBody is now optional");
      const bj = jsonContent(base, bBody);
      const hj = jsonContent(head, hBody);
      if (bj && hj && bj.schema !== undefined && hj.schema !== undefined) {
        compareSchema(sctx, bj.schema, hj.schema, "request", "requestBody", 0, new Set(), new Set());
      } else if (bj && !hj) {
        add("OAPI-REQ-TYPE-CHANGED", "breaking", "requestBody", "requestBody no longer accepts " + bj.key);
      }
    }
  }

  // Responses
  const bRes = isObj(bOp.responses) ? bOp.responses : {};
  const hRes = isObj(hOp.responses) ? hOp.responses : {};
  for (const code of Object.keys(bRes)) {
    if (!is2xx(code)) continue;
    if (!(code in hRes)) {
      add("OAPI-RES-REMOVED", "breaking", "responses." + code, "success response " + code + " removed");
      continue;
    }
    const bj = jsonContent(base, bRes[code]);
    const hj = jsonContent(head, hRes[code]);
    if (bj && hj && bj.schema !== undefined && hj.schema !== undefined) {
      compareSchema(sctx, bj.schema, hj.schema, "response", "responses." + code, 0, new Set(), new Set());
    } else if (bj && bj.schema !== undefined && !hj) {
      const props = Object.keys(normSchema(base, bj.schema, new Set()).properties || {});
      if (props.length) add("OAPI-RES-FIELD-REMOVED", "breaking", "responses." + code, "JSON body removed from success response " + code);
    }
  }
  for (const code of Object.keys(hRes)) {
    if (is2xx(code) && !(code in bRes)) add("OAPI-RES-ADDED", "info", "responses." + code, "success response " + code + " added");
  }

  // Security
  const bAnon = allowsAnonymous(effectiveSecurity(base, bOp));
  const hAnon = allowsAnonymous(effectiveSecurity(head, hOp));
  if (bAnon && !hAnon) add("OAPI-AUTH-TIGHTENED", "breaking", "security", "operation now requires authentication; anonymous access removed");
  if (!bAnon && hAnon) add("OAPI-AUTH-RELAXED", "info", "security", "operation now allows anonymous access");
}

export async function diffFiles(baseFile, headFile, opts = {}) {
  const [base, head] = await Promise.all([loadSpec(baseFile), loadSpec(headFile)]);
  return diffSpecs(base, head, { ...opts, baseName: baseFile, headName: headFile });
}

export function formatText(report) {
  const lines = [];
  lines.push("openapi-breaking-diff " + VERSION);
  lines.push("base: " + report.base);
  lines.push("head: " + report.head);
  lines.push("");
  const order = { breaking: 0, warning: 1, info: 2 };
  const sorted = [...report.changes].sort((a, b) => order[a.severity] - order[b.severity]);
  for (const c of sorted) {
    const where = [c.method, c.path].filter(Boolean).join(" ");
    lines.push(c.severity.toUpperCase().padEnd(9) + c.id.padEnd(28) + (where ? where + "  " : "") + c.location + "  " + c.message);
  }
  if (sorted.length) lines.push("");
  lines.push((report.ok ? "PASS" : "FAIL") + ": " + report.breakingCount + " breaking, " + report.warningCount + " warning, " + report.nonBreakingCount + " non-breaking");
  return lines.join("\n") + "\n";
}
