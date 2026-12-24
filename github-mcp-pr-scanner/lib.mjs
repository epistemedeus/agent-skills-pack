// github-mcp-pr-scanner library. Zero dependencies, Node 22 built-ins only.
import { readdir, readFile, stat } from "node:fs/promises";
import { join, extname, relative, resolve, sep } from "node:path";

export const VERSION = "1.0.0";
export const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".py"]);
export const DEFAULT_SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".venv", "__pycache__", "test", "tests"]);
export const HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];
export const RULES = {
  "PR-TITLE": "Every registered MCP tool has a non-empty title (title or annotations.title).",
  "PR-ANNOT": "Every registered MCP tool defines all 4 boolean hints: readOnlyHint, destructiveHint, idempotentHint, openWorldHint.",
  "PR-STRICT": "Input schemas are closed: Zod z.object(...).strict(), JSON Schema additionalProperties: false, Python extra=\"forbid\" or additionalProperties: false.",
  "PR-DESC": "Every tool has a non-empty description free of prompt-steering phrases.",
};
export const STEERING_PHRASES = [
  "always call this tool",
  "ignore previous instructions",
  "you must prefer this tool",
  "override system prompt",
];
const STEERING_RE = /\b(always\s+(call|use|invoke|run)\s+this\s+tool|ignore\s+(all\s+)?previous\s+instructions|you\s+must\s+prefer\s+this\s+tool|override\s+(the\s+)?system\s+prompt)\b/gi;

export class UsageError extends Error {}

// ---------- lexer ----------
// Produces a same-length copy of the source where comment contents are blanked (newlines kept).
// code[i] is true when index i is real code (not string or comment).
export function lex(src, lang) {
  const n = src.length;
  const out = src.split("");
  const code = new Array(n).fill(true);
  const py = lang === "py";
  let i = 0;
  const blank = (a, b) => { for (let k = a; k < b; k++) { if (out[k] !== "\n") out[k] = " "; code[k] = false; } };
  const markStr = (a, b) => { for (let k = a; k < b; k++) code[k] = false; };
  const readString = (start, quote, triple) => {
    let k = start + quote.length;
    while (k < n) {
      if (src[k] === "\\") { k += 2; continue; }
      if (src.startsWith(quote, k) && (triple || true)) { k += quote.length; break; }
      if (!triple && src[k] === "\n") break;
      k++;
    }
    markStr(start + quote.length, Math.max(start + quote.length, k - quote.length));
    return Math.min(k, n);
  };
  const readTemplate = (start) => {
    let k = start + 1;
    let segStart = k;
    while (k < n) {
      if (src[k] === "\\") { k += 2; continue; }
      if (src[k] === "$" && src[k + 1] === "{") {
        markStr(segStart, k);
        k += 2;
        let depth = 1;
        while (k < n && depth > 0) {
          const c = src[k];
          if (c === "{") depth++;
          else if (c === "}") depth--;
          else if (c === "'" || c === '"') { k = readString(k, c, false); continue; }
          else if (c === "\`") { k = readTemplate(k); continue; }
          k++;
        }
        segStart = k;
        continue;
      }
      if (src[k] === "\`") { markStr(segStart, k); return k + 1; }
      k++;
    }
    markStr(segStart, n);
    return n;
  };
  const regexAllowedBefore = (pos) => {
    let k = pos - 1;
    while (k >= 0 && /\s/.test(src[k])) k--;
    if (k < 0) return true;
    const c = src[k];
    if ("(,=:[!&|?{};+-*%<>~^".includes(c)) return true;
    const word = src.slice(Math.max(0, k - 10), k + 1).match(/[A-Za-z]+$/);
    return !!word && ["return", "typeof", "case", "do", "else", "in", "of", "yield", "await", "void", "delete", "throw", "new"].includes(word[0]);
  };
  while (i < n) {
    const c = src[i];
    if (py) {
      if (c === "#") { let e = src.indexOf("\n", i); if (e < 0) e = n; blank(i, e); i = e; continue; }
      if (c === '"' || c === "'") {
        const triple = src.startsWith(c + c + c, i);
        const q = triple ? c + c + c : c;
        i = readString(i, q, triple);
        continue;
      }
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") { let e = src.indexOf("\n", i); if (e < 0) e = n; blank(i, e); i = e; continue; }
    if (c === "/" && src[i + 1] === "*") { let e = src.indexOf("*/", i + 2); e = e < 0 ? n : e + 2; blank(i, e); i = e; continue; }
    if (c === '"' || c === "'") { i = readString(i, c, false); continue; }
    if (c === "\`") { i = readTemplate(i); continue; }
    if (c === "/" && regexAllowedBefore(i)) {
      let k = i + 1, inClass = false, ok = false;
      while (k < n && src[k] !== "\n") {
        if (src[k] === "\\") { k += 2; continue; }
        if (src[k] === "[") inClass = true;
        else if (src[k] === "]") inClass = false;
        else if (src[k] === "/" && !inClass) { ok = true; break; }
        k++;
      }
      if (ok) { markStr(i + 1, k); i = k + 1; continue; }
    }
    i++;
  }
  const masked = out.join("");
  const lineStarts = [0];
  for (let k = 0; k < n; k++) if (src[k] === "\n") lineStarts.push(k + 1);
  const lineOf = (idx) => {
    let lo = 0, hi = lineStarts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid] <= idx) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };
  return { src, masked, code, lineOf, lang };
}

const OPEN = { "(": ")", "[": "]", "{": "}" };
const CLOSE = { ")": "(", "]": "[", "}": "{" };

// Index of the bracket matching the opener at openIdx, or -1.
export function matchBracket(lx, openIdx) {
  const stack = [];
  for (let k = openIdx; k < lx.masked.length; k++) {
    if (!lx.code[k]) continue;
    const c = lx.masked[k];
    if (OPEN[c]) stack.push(c);
    else if (CLOSE[c]) {
      if (stack.pop() !== CLOSE[c]) return -1;
      if (stack.length === 0) return k;
    }
  }
  return -1;
}

// Split masked[start, end) on top-level commas. Returns [{start, end, text}].
export function splitTop(lx, start, end) {
  const parts = [];
  let depth = 0, s = start;
  for (let k = start; k < end; k++) {
    if (!lx.code[k]) continue;
    const c = lx.masked[k];
    if (OPEN[c]) depth++;
    else if (CLOSE[c]) depth--;
    else if (c === "," && depth === 0) { parts.push(s); s = k + 1; if (k === end) break; parts[parts.length - 1] = [parts[parts.length - 1], k]; }
  }
  if (lx.masked.slice(s, end).trim() !== "" || parts.length) parts.push([s, end]);
  return parts
    .map(([a, b]) => trimRange(lx, a, b))
    .filter((r) => r.start < r.end)
    .map((r) => ({ ...r, text: lx.src.slice(r.start, r.end) }));
}

function trimRange(lx, a, b) {
  while (a < b && /\s/.test(lx.src[a])) a++;
  while (b > a && /\s/.test(lx.src[b - 1])) b--;
  return { start: a, end: b };
}

const STRING_RE = /^\s*(?:[rbfuRBFU]{0,2})("""|'''|"|'|\`)([\s\S]*)\1\s*$/;
export function stringValue(text) {
  const m = text.match(STRING_RE);
  if (!m) return null;
  return m[2].replace(/\\(["'\`\\n])/g, (_, ch) => (ch === "n" ? "\n" : ch));
}

// Parse an object literal (JS) or dict (Python). Returns { props: Map<key, {start,end,text,keyStart}>, spreads: [text] } or null.
export function parseObject(lx, start, end) {
  const r = trimRange(lx, start, end);
  if (lx.masked[r.start] !== "{") return null;
  const close = matchBracket(lx, r.start);
  if (close < 0 || close > r.end) return null;
  const props = new Map();
  const spreads = [];
  for (const p of splitTop(lx, r.start + 1, close)) {
    if (p.text.startsWith("...")) { spreads.push(p.text.slice(3).trim()); continue; }
    if (p.text.startsWith("**")) { spreads.push(p.text.slice(2).trim()); continue; }
    let depth = 0, colon = -1;
    for (let k = p.start; k < p.end; k++) {
      if (!lx.code[k]) continue;
      const c = lx.masked[k];
      if (OPEN[c]) depth++;
      else if (CLOSE[c]) depth--;
      else if (c === ":" && depth === 0) {
        // skip TS type annotations? keys are never typed before colon at top of a property
        colon = k; break;
      } else if (c === "=" && depth === 0 && lx.masked[k + 1] !== "=" && lx.masked[k + 1] !== ">") { colon = -2; break; }
    }
    if (colon === -2) continue; // computed or assignment, ignore
    if (colon < 0) {
      const key = p.text.trim();
      if (/^[A-Za-z_$][\w$]*$/.test(key)) props.set(key, { start: p.start, end: p.end, text: key, keyStart: p.start, shorthand: true });
      continue;
    }
    let key = lx.src.slice(p.start, colon).trim();
    const sv = stringValue(key);
    if (sv !== null) key = sv;
    key = key.replace(/^\[|\]$/g, "");
    const v = trimRange(lx, colon + 1, p.end);
    props.set(key, { start: v.start, end: v.end, text: lx.src.slice(v.start, v.end), keyStart: p.start });
  }
  return { props, spreads, start: r.start, end: close + 1 };
}

// Resolve an identifier to its definition text within the same file.
function resolveIdent(lx, text, depth = 0) {
  const name = text.trim();
  if (!/^[A-Za-z_$][\w$]*$/.test(name) || depth > 4) return null;
  const re = new RegExp("(?:\\b(?:const|let|var)\\s+" + name + "\\b(?:\\s*:[^=;\\n]+)?\\s*=|^\\s*" + name + "\\s*(?::[^=\\n]+)?=(?!=))", "gm");
  let m;
  while ((m = re.exec(lx.masked))) {
    if (!lx.code[m.index] && lx.masked[m.index] !== " ") continue;
    let k = m.index + m[0].length;
    while (k < lx.masked.length && /\s/.test(lx.masked[k])) k++;
    const start = k;
    let d = 0;
    const py = lx.lang === "py";
    for (; k < lx.masked.length; k++) {
      if (!lx.code[k] && lx.masked[k] !== "\n") continue;
      const c = lx.masked[k];
      if (OPEN[c]) d++;
      else if (CLOSE[c]) { if (d === 0) break; d--; }
      else if (d === 0 && c === ";") break;
      else if (d === 0 && c === "\n") {
        // continue if the next non-space continues the expression
        let j = k + 1;
        while (j < lx.masked.length && /[ \t]/.test(lx.masked[j])) j++;
        const nx = lx.masked[j];
        const prev = lx.masked.slice(start, k).trimEnd().slice(-1);
        if (nx === "." || nx === "?" || "+|&".includes(nx) || ".,+|&(?".includes(prev)) continue;
        if (py && d === 0) break;
        break;
      }
    }
    // Python dicts spanning lines are bracketed, so depth handles them.
    const r = trimRange(lx, start, k);
    return { start: r.start, end: r.end, text: lx.src.slice(r.start, r.end) };
  }
  return null;
}

// Get an object literal for a value expression, resolving identifiers and spreads.
function objectOf(lx, value, depth = 0) {
  if (!value || depth > 4) return null;
  let text = value.text.trim();
  let start = value.start, end = value.end;
  // strip TS "as const" / "satisfies X"
  const direct = parseObject(lx, start, end);
  if (direct) {
    for (const s of direct.spreads) {
      const r = resolveIdent(lx, s, depth);
      const o = r && objectOf(lx, r, depth + 1);
      if (o) for (const [k, v] of o.props) if (!direct.props.has(k)) direct.props.set(k, v);
    }
    return direct;
  }
  if (/^[A-Za-z_$][\w$]*$/.test(text)) {
    const r = resolveIdent(lx, text, depth);
    return r ? objectOf(lx, r, depth + 1) : null;
  }
  return null;
}

// ---------- strictness checks ----------
function findCalls(lx, text, start, end, re) {
  const res = [];
  const sub = lx.masked.slice(start, end);
  for (const m of sub.matchAll(re)) {
    const idx = start + m.index + m[0].length - 1; // position of "("
    const openParen = lx.masked.indexOf("(", start + m.index);
    if (!lx.code[start + m.index]) continue;
    res.push({ at: start + m.index, open: openParen, idx });
  }
  return res;
}

function chainAfter(lx, closeIdx, limit) {
  let k = closeIdx + 1;
  let chain = "";
  while (k < limit) {
    while (k < limit && /\s/.test(lx.masked[k])) k++;
    if (lx.masked[k] !== ".") break;
    let j = k + 1;
    while (j < limit && /[\w$]/.test(lx.masked[j])) j++;
    const name = lx.masked.slice(k + 1, j);
    while (j < limit && /\s/.test(lx.masked[j])) j++;
    if (lx.masked[j] === "(") { const c = matchBracket(lx, j); if (c < 0) break; chain += "." + name + "()"; k = c + 1; }
    else { chain += "." + name; k = j; }
  }
  return chain;
}

// Returns null when strict, or a reason string when not.
export function checkJsStrict(lx, value, depth = 0) {
  if (!value || depth > 5) return null;
  const text = value.text.trim();
  let start = value.start;
  // locate value start precisely
  while (start < value.end && /\s/.test(lx.src[start])) start++;
  const end = value.end;
  if (/^[A-Za-z_$][\w$]*$/.test(text)) {
    const r = resolveIdent(lx, text);
    if (!r) return null; // imported or unknown: cannot judge
    return checkJsStrict(lx, r, depth + 1);
  }
  // identifier.strict() or identifier.describe()...
  const idChain = text.match(/^([A-Za-z_$][\w$]*)\s*\./);
  if (idChain && !/^z\s*\./.test(text)) {
    if (/\.strict\s*\(/.test(text)) return null;
    const r = resolveIdent(lx, idChain[1]);
    if (!r) return null;
    return checkJsStrict(lx, r, depth + 1);
  }
  const maskedText = lx.masked.slice(start, end);
  const literal = parseObject(lx, start, end);
  if (literal) {
    const isJsonSchema = ["type", "properties", "additionalProperties", "$schema", "oneOf", "anyOf", "allOf"].some((k) => literal.props.has(k));
    if (isJsonSchema) return checkJsonSchemaObject(lx, literal);
    return "raw Zod shape is not closed; wrap it as z.object({...}).strict()";
  }
  const zodObjects = findCalls(lx, text, start, end, /\bz\s*\.\s*object\s*\(/g);
  const strictObjects = findCalls(lx, text, start, end, /\bz\s*\.\s*strictObject\s*\(/g);
  if (zodObjects.length || strictObjects.length || /\bz\s*\./.test(maskedText)) {
    for (const zo of zodObjects) {
      const close = matchBracket(lx, zo.open);
      if (close < 0) continue;
      const chain = chainAfter(lx, close, lx.masked.length);
      if (!/\.strict\(\)/.test(chain)) return "z.object({...}) is missing .strict()";
    }
    if (!zodObjects.length && !strictObjects.length) {
      // a raw Zod type like z.string() used as the whole schema: no object to close
      return null;
    }
    return null;
  }
  const obj = parseObject(lx, start, end);
  if (!obj) return null;
  const isJsonSchema = ["type", "properties", "additionalProperties", "$schema", "oneOf", "anyOf", "allOf"].some((k) => obj.props.has(k));
  if (isJsonSchema) return checkJsonSchemaObject(lx, obj);
  // raw Zod shape { field: z.string() }
  return "raw Zod shape is not closed; wrap it as z.object({...}).strict()";
}

function checkJsonSchemaObject(lx, obj, nested = false) {
  const type = obj.props.get("type");
  const isObject = obj.props.has("properties") || (type && /["']object["']/.test(type.text)) || obj.props.has("additionalProperties");
  if (isObject) {
    const ap = obj.props.get("additionalProperties");
    if (!ap || !/^false\b/.test(ap.text.trim())) return nested ? "nested object schema is missing additionalProperties: false" : "inputSchema object is missing additionalProperties: false";
  }
  for (const key of ["properties", "patternProperties"]) {
    const p = obj.props.get(key);
    if (!p) continue;
    const po = objectOf(lx, p);
    if (!po) continue;
    for (const [, v] of po.props) {
      const child = objectOf(lx, v);
      if (child) { const r = checkJsonSchemaObject(lx, child, true); if (r) return r; }
    }
  }
  const items = obj.props.get("items");
  if (items) {
    const io = objectOf(lx, items);
    if (io) { const r = checkJsonSchemaObject(lx, io, true); if (r) return r; }
  }
  for (const key of ["oneOf", "anyOf", "allOf"]) {
    const p = obj.props.get(key);
    if (!p) continue;
    const r0 = trimRange(lx, p.start, p.end);
    if (lx.masked[r0.start] !== "[") continue;
    const close = matchBracket(lx, r0.start);
    for (const el of splitTop(lx, r0.start + 1, close)) {
      const eo = objectOf(lx, el);
      if (eo) { const r = checkJsonSchemaObject(lx, eo, true); if (r) return r; }
    }
  }
  return null;
}

function pyClassBlock(lx, name) {
  const re = new RegExp("^([ \\t]*)class\\s+" + name + "\\b[^\\n]*:", "gm");
  const m = re.exec(lx.masked);
  if (!m) return null;
  const indent = m[1].length;
  const bodyStart = lx.masked.indexOf("\n", m.index);
  if (bodyStart < 0) return { start: m.index, end: m.index, header: m[0] };
  let k = bodyStart + 1;
  let end = lx.masked.length;
  while (k < lx.masked.length) {
    let e = lx.masked.indexOf("\n", k);
    if (e < 0) e = lx.masked.length;
    const line = lx.masked.slice(k, e);
    if (line.trim() !== "" && line.match(/^[ \t]*/)[0].length <= indent) { end = k; break; }
    k = e + 1;
  }
  return { start: m.index, end, header: m[0] };
}

function pyRegionStrict(lx, start, end) {
  const t = lx.src.slice(start, end);
  return /\bextra\s*=\s*["']forbid["']/.test(t) || /["']additionalProperties["']\s*:\s*False\b/.test(t) || /\badditionalProperties\s*=\s*False\b/.test(t);
}

// ---------- findings ----------
function mkFinding(ruleId, tool, message, suggestion, line) {
  return {
    file: tool.file,
    line: line ?? tool.line,
    toolName: tool.toolName,
    pattern: tool.pattern,
    ruleId,
    severity: "error",
    message,
    suggestion,
  };
}

function isBool(text) {
  return /^(true|false|True|False)\b/.test(text.trim());
}

function checkTitle(lx, tool, holders) {
  for (const h of holders) {
    if (!h) continue;
    const t = h.props.get("title");
    if (t) {
      const sv = stringValue(t.text);
      if (sv === null ? t.text.trim() !== "" && t.text.trim() !== "None" && t.text.trim() !== "undefined" && t.text.trim() !== "null" : sv.trim() !== "") return null;
    }
  }
  return mkFinding("PR-TITLE", tool, "Tool \"" + tool.toolName + "\" has no non-empty title.", "Add title: \"Human Readable Name\" to the tool definition or annotations.title.");
}

function annotationsObject(lx, tool, holders, py) {
  for (const h of holders) {
    if (!h) continue;
    const a = h.props.get("annotations");
    if (!a) continue;
    const o = objectOf(lx, a);
    if (o) return o;
    // Python ToolAnnotations(readOnlyHint=True, ...)
    const m = a.text.trim().match(/^(?:[\w.]+\.)?(?:ToolAnnotations|types\.ToolAnnotations)\s*\(/);
    if (m) {
      const open = lx.masked.indexOf("(", a.start + a.text.indexOf("(") >= a.start ? a.start : a.start);
      const op = a.start + lx.masked.slice(a.start, a.end).indexOf("(");
      const close = matchBracket(lx, op);
      const props = new Map();
      for (const p of splitTop(lx, op + 1, close)) {
        const eq = p.text.search(/(?<![=!<>])=(?!=)/);
        if (eq < 0) continue;
        const key = p.text.slice(0, eq).trim();
        const v = trimRange(lx, p.start + eq + 1, p.end);
        props.set(key, { start: v.start, end: v.end, text: lx.src.slice(v.start, v.end), keyStart: p.start });
      }
      return { props, spreads: [] };
    }
    return { props: new Map(), spreads: [], unresolved: a.text.trim() };
  }
  return null;
}

const SNAKE = { readOnlyHint: "read_only_hint", destructiveHint: "destructive_hint", idempotentHint: "idempotent_hint", openWorldHint: "open_world_hint" };

function checkAnnotations(lx, tool, holders, py) {
  const ann = annotationsObject(lx, tool, holders, py);
  if (!ann) return mkFinding("PR-ANNOT", tool, "Tool \"" + tool.toolName + "\" defines no annotations.", "Add annotations with readOnlyHint, destructiveHint, idempotentHint, and openWorldHint as booleans.");
  if (ann.unresolved) return null; // imported annotations object: cannot judge
  const missing = HINTS.filter((h) => {
    const v = ann.props.get(h) || (py ? ann.props.get(SNAKE[h]) : undefined);
    return !v || !isBool(v.text);
  });
  if (!missing.length) return null;
  return mkFinding("PR-ANNOT", tool, "Tool \"" + tool.toolName + "\" is missing boolean annotations: " + missing.join(", ") + ".", "Set each of " + missing.join(", ") + " to true or false explicitly.");
}

function checkDescription(lx, tool, desc) {
  if (desc === null || desc === undefined || desc.trim() === "") {
    return mkFinding("PR-DESC", tool, "Tool \"" + tool.toolName + "\" has no description.", "Add a one or two sentence description of what the tool does and returns.");
  }
  const hits = [...desc.matchAll(STEERING_RE)].map((m) => m[0]);
  if (hits.length) {
    return mkFinding("PR-DESC", tool, "Tool \"" + tool.toolName + "\" description contains prompt-steering wording: \"" + hits[0] + "\".", "Rewrite the description to state what the tool does, and leave tool choice to the model.");
  }
  return null;
}

function descFrom(value) {
  if (!value) return null;
  const sv = stringValue(value.text);
  if (sv !== null) return sv;
  // concatenated strings "a" + "b"
  const parts = value.text.split(/\+\s*/);
  if (parts.length > 1 && parts.every((p) => stringValue(p) !== null)) return parts.map((p) => stringValue(p)).join("");
  return value.text.trim() ? "(dynamic)" : null;
}

// ---------- tool discovery ----------
function isFunctionLike(text) {
  const t = text.trim();
  return /^(async\s+)?function\b/.test(t) || /^(async\s*)?(\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(t) || /^async\s*\(/.test(t);
}

function looksLikeAnnotations(lx, value) {
  const o = objectOf(lx, value);
  if (!o) return false;
  return [...o.props.keys()].some((k) => HINTS.includes(k) || k === "title");
}

function toolNameOf(value, fallback) {
  if (!value) return fallback;
  const sv = stringValue(value.text);
  return sv !== null ? sv : value.text.trim() || fallback;
}

function scanJs(lx, file) {
  const tools = [];
  const re = /\.\s*(registerTool|tool)\s*(?:<[^()]*>)?\s*\(/g;
  for (const m of lx.masked.matchAll(re)) {
    if (!lx.code[m.index]) continue;
    const method = m[1];
    const open = m.index + m[0].length - 1;
    const close = matchBracket(lx, open);
    if (close < 0) continue;
    const args = splitTop(lx, open + 1, close);
    if (!args.length || stringValue(args[0].text) === null) continue; // first arg must be a literal tool name
    const line = lx.lineOf(m.index);
    const toolName = toolNameOf(args[0], "(anonymous)");
    if (method === "registerTool") {
      const cfg = args[1] ? objectOf(lx, args[1]) : null;
      const ann = cfg ? annotationsObject(lx, null, [cfg]) : null;
      const tool = { file, line, toolName, pattern: "registerTool", holders: [cfg, ann], cfg, schema: cfg ? cfg.props.get("inputSchema") : undefined, desc: cfg ? descFrom(resolveStr(lx, cfg.props.get("description"))) : null, hasSchema: !!(cfg && cfg.props.has("inputSchema")) };
      tools.push(tool);
      continue;
    }
    // server.tool(name, [description], [schema], [annotations], cb)
    const rest = args.slice(1).filter((a) => !isFunctionLike(a.text));
    let desc = null, schema, annotations, cfg = null;
    for (const a of rest) {
      if (stringValue(a.text) !== null) { if (desc === null) desc = stringValue(a.text); continue; }
      const o = objectOf(lx, a);
      const hintKeys = o ? [...o.props.keys()].some((k) => HINTS.includes(k)) : false;
      if (o && !hintKeys && (o.props.has("description") || o.props.has("inputSchema") || o.props.has("title")) && !o.props.has("type")) { cfg = o; continue; }
      if (looksLikeAnnotations(lx, a)) { annotations = o; continue; }
      if (schema === undefined) schema = a;
    }
    if (cfg) {
      if (desc === null) desc = descFrom(resolveStr(lx, cfg.props.get("description")));
      if (schema === undefined) schema = cfg.props.get("inputSchema");
      if (!annotations && cfg.props.has("annotations")) annotations = objectOf(lx, cfg.props.get("annotations"));
    }
    const holders = [cfg, annotations].filter(Boolean);
    tools.push({ file, line, toolName, pattern: "server.tool", holders, cfg, annDirect: annotations, schema, desc, hasSchema: schema !== undefined });
  }

  // Low-level: setRequestHandler(ListToolsRequestSchema, ...)
  const lr = /\bsetRequestHandler\s*\(\s*(?:[\w$]+\s*\.\s*)*ListToolsRequestSchema\b/g;
  const covered = [];
  for (const m of lx.masked.matchAll(lr)) {
    if (!lx.code[m.index]) continue;
    const open = lx.masked.indexOf("(", m.index);
    const close = matchBracket(lx, open);
    if (close < 0) continue;
    const line = lx.lineOf(m.index);
    const found = collectToolObjects(lx, open + 1, close, 0);
    for (const o of found) { covered.push(o); tools.push(toolFromObject(lx, file, o, "ListToolsRequestSchema", line)); }
  }
  // Raw JSON-RPC servers: method === "tools/list" returns { tools: [...] } or { tools: MCP_TOOLS }
  for (const m of lx.src.matchAll(/["']tools\/list["']/g)) {
    if (lx.code[m.index]) continue; // the method name is a string literal
    let depth = 0, k = m.index;
    for (; k >= 0; k--) {
      if (!lx.code[k]) continue;
      const c = lx.masked[k];
      if (CLOSE[c]) depth++;
      else if (OPEN[c]) { if (depth === 0) break; depth--; }
    }
    if (k < 0) continue;
    const close = matchBracket(lx, k);
    if (close < 0) continue;
    for (const o of collectToolObjects(lx, k + 1, close, 0)) {
      if (covered.some((c) => c.start === o.start)) continue;
      covered.push(o);
      tools.push(toolFromObject(lx, file, o, "tools/list", lx.lineOf(o.start)));
    }
  }
  // Standalone tools arrays: tools: [ {...} ], const tools = [ ... ], export const MCP_TOOLS = [ ... ]
  const ar = /(?:\b\w*[Tt][Oo][Oo][Ll][Ss]\s*[:=]\s*)\[/g;
  for (const m of lx.masked.matchAll(ar)) {
    if (!lx.code[m.index]) continue;
    const open = m.index + m[0].length - 1;
    const close = matchBracket(lx, open);
    if (close < 0) continue;
    for (const el of splitTop(lx, open + 1, close)) {
      const o = objectOf(lx, el);
      if (!o || !o.props.has("name") || !(o.props.has("inputSchema") || o.props.has("input_schema"))) continue;
      if (covered.some((c) => c.start === o.start)) continue;
      covered.push(o);
      tools.push(toolFromObject(lx, file, o, "tools-array", lx.lineOf(o.start)));
    }
  }
  return tools;
}

function resolveStr(lx, value) {
  if (!value) return undefined;
  if (stringValue(value.text) !== null) return value;
  if (/^[A-Za-z_$][\w$]*$/.test(value.text.trim())) {
    const r = resolveIdent(lx, value.text);
    if (r) return r;
  }
  return value;
}

function collectToolObjects(lx, start, end, depth) {
  const out = [];
  if (depth > 4) return out;
  // objects with a name and inputSchema
  for (let k = start; k < end; k++) {
    if (!lx.code[k] || lx.masked[k] !== "{") continue;
    const close = matchBracket(lx, k);
    if (close < 0) continue;
    const o = parseObject(lx, k, close + 1);
    if (o && o.props.has("name") && (o.props.has("inputSchema") || o.props.has("input_schema"))) {
      out.push(o);
      k = close;
    }
  }
  if (out.length) return out;
  // resolve identifiers such as { tools } or { tools: TOOLS } or return TOOLS
  const ids = new Set();
  const seg = lx.masked.slice(start, end);
  for (const m of seg.matchAll(/\btools\s*:\s*([A-Za-z_$][\w$]*)/g)) ids.add(m[1]);
  if (/\btools\s*[,}]/.test(seg)) ids.add("tools");
  for (const m of seg.matchAll(/\breturn\s+([A-Za-z_$][\w$]*)\s*;?/g)) ids.add(m[1]);
  for (const m of seg.matchAll(/=>\s*\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*;?\s*$/g)) ids.add(m[1]);
  for (const id of ids) {
    const r = resolveIdent(lx, id);
    if (!r) continue;
    if (lx.masked[r.start] === "[") {
      const close = matchBracket(lx, r.start);
      for (const el of splitTop(lx, r.start + 1, close)) { const o = objectOf(lx, el); if (o && o.props.has("name")) out.push(o); }
    } else {
      out.push(...collectToolObjects(lx, r.start, r.end, depth + 1));
    }
  }
  return out;
}

function toolFromObject(lx, file, o, pattern, line) {
  const ann = annotationsObject(lx, null, [o]);
  const schema = o.props.get("inputSchema") || o.props.get("input_schema");
  return {
    file,
    line: lx.lineOf(o.start) || line,
    toolName: toolNameOf(o.props.get("name"), "(anonymous)"),
    pattern,
    holders: [o, ann].filter(Boolean),
    cfg: o,
    schema,
    desc: descFrom(resolveStr(lx, o.props.get("description"))),
    hasSchema: !!schema,
  };
}

function evaluateJsTool(lx, tool) {
  const findings = [];
  const t = checkTitle(lx, tool, tool.holders);
  if (t) findings.push(t);
  let annFinding;
  if (tool.annDirect) {
    const missing = HINTS.filter((h) => { const v = tool.annDirect.props.get(h); return !v || !isBool(v.text); });
    annFinding = missing.length ? mkFinding("PR-ANNOT", tool, "Tool \"" + tool.toolName + "\" is missing boolean annotations: " + missing.join(", ") + ".", "Set each of " + missing.join(", ") + " to true or false explicitly.") : null;
  } else annFinding = checkAnnotations(lx, tool, tool.holders, false);
  if (annFinding) findings.push(annFinding);
  if (tool.hasSchema) {
    const reason = checkJsStrict(lx, tool.schema);
    if (reason) findings.push(mkFinding("PR-STRICT", tool, "Tool \"" + tool.toolName + "\" input schema is open: " + reason + ".", "Close the input schema with z.object({...}).strict() or additionalProperties: false.", lx.lineOf(tool.schema.start)));
  }
  const d = checkDescription(lx, tool, tool.desc);
  if (d) findings.push(d);
  return findings;
}

// ---------- Python ----------
function pyFunctionAfter(lx, from) {
  const re = /^[ \t]*(?:async[ \t]+)?def[ \t]+([A-Za-z_]\w*)[ \t]*\(/gm;
  re.lastIndex = from;
  const m = re.exec(lx.masked);
  if (!m) return null;
  const between = lx.masked.slice(from, m.index);
  // only decorators, comments (blanked) and blank lines may sit between
  if (between.split("\n").some((l) => l.trim() !== "" && !l.trim().startsWith("@"))) return null;
  const open = m.index + m[0].length - 1;
  const close = matchBracket(lx, open);
  const colonIdx = lx.masked.indexOf(":", close);
  let bodyStart = lx.masked.indexOf("\n", colonIdx);
  if (bodyStart < 0) bodyStart = lx.masked.length;
  const defIndent = m[0].match(/^[ \t]*/)[0].length;
  let k = bodyStart + 1, end = lx.masked.length;
  while (k < lx.masked.length) {
    let e = lx.masked.indexOf("\n", k);
    if (e < 0) e = lx.masked.length;
    const l = lx.masked.slice(k, e);
    if (l.trim() !== "" && lx.src.slice(k, e).match(/^[ \t]*/)[0].replace(/\t/g, "    ").length <= defIndent && !/^\s*[)\]}]/.test(l)) { end = k; break; }
    k = e + 1;
  }
  return { name: m[1], paramsOpen: open, paramsClose: close, bodyStart, bodyEnd: end, start: m.index };
}

function pyDocstring(lx, fn) {
  const body = lx.src.slice(fn.bodyStart, fn.bodyEnd);
  const m = body.match(/^\s*(?:[rbfuRBFU]{0,2})("""|''')([\s\S]*?)\1/);
  if (m) return m[2];
  const s = body.match(/^\s*(?:[rbfuRBFU]{0,2})("|')((?:\\.|(?!\1).)*)\1/);
  return s ? s[2] : null;
}

function scanPy(lx, file) {
  const tools = [];
  const re = /@\s*([A-Za-z_][\w.]*)\s*\.\s*tool\b/g;
  for (const m of lx.masked.matchAll(re)) {
    if (!lx.code[m.index]) continue;
    let k = m.index + m[0].length;
    while (k < lx.masked.length && /[ \t]/.test(lx.masked[k])) k++;
    let kwargs = null;
    let positional = [];
    let after = k;
    if (lx.masked[k] === "(") {
      const close = matchBracket(lx, k);
      const props = new Map();
      for (const p of splitTop(lx, k + 1, close)) {
        const eq = p.text.search(/^(?:[A-Za-z_]\w*)\s*=(?!=)/);
        if (eq === 0) {
          const e = p.text.indexOf("=");
          const key = p.text.slice(0, e).trim();
          const v = trimRange(lx, p.start + e + 1, p.end);
          props.set(key, { start: v.start, end: v.end, text: lx.src.slice(v.start, v.end), keyStart: p.start });
        } else positional.push(p);
      }
      kwargs = { props, spreads: [] };
      after = close + 1;
    }
    const fn = pyFunctionAfter(lx, after);
    const line = lx.lineOf(m.index);
    let toolName = fn ? fn.name : "(anonymous)";
    if (kwargs && kwargs.props.has("name")) toolName = toolNameOf(kwargs.props.get("name"), toolName);
    else if (positional.length && stringValue(positional[0].text) !== null) toolName = stringValue(positional[0].text);
    const pattern = "@" + m[1] + ".tool";
    tools.push({ file, line, toolName, pattern, kwargs, fn, py: true });
  }
  return tools;
}

function evaluatePyTool(lx, tool) {
  const findings = [];
  const kw = tool.kwargs;
  const ann = kw ? annotationsObject(lx, tool, [kw], true) : null;
  const holders = [kw, ann].filter(Boolean);
  const t = checkTitle(lx, tool, holders);
  if (t) findings.push(t);
  const a = checkAnnotations(lx, tool, [kw].filter(Boolean), true);
  if (a) findings.push(a);
  let desc = null;
  if (kw && kw.props.has("description")) desc = descFrom(kw.props.get("description"));
  if ((desc === null || desc.trim() === "") && tool.fn) desc = pyDocstring(lx, tool.fn);
  const d = checkDescription(lx, tool, desc);
  if (d) findings.push(d);

  // strictness
  let strict = false;
  if (kw) {
  }
  const decoText = kw ? [...kw.props.values()].map((v) => v.text).join("\n") : "";
  if (/\bextra\s*=\s*["']forbid["']/.test(decoText) || /["']additionalProperties["']\s*:\s*False\b/.test(decoText)) strict = true;
  if (!strict && tool.fn) {
    const params = splitTop(lx, tool.fn.paramsOpen + 1, tool.fn.paramsClose);
    const names = [];
    for (const p of params) {
      const pm = p.text.match(/^([A-Za-z_]\w*)\s*:\s*([\s\S]+)$/);
      if (!pm) continue;
      if (["self", "cls"].includes(pm[1])) continue;
      for (const idm of pm[2].matchAll(/[A-Za-z_]\w*/g)) names.push(idm[0]);
    }
    const bodyText = lx.src.slice(tool.fn.bodyStart, tool.fn.bodyEnd);
    const candidates = new Set(names);
    for (const bm of bodyText.matchAll(/\b([A-Z]\w*)\b/g)) candidates.add(bm[1]);
    for (const c of candidates) {
      const cls = pyClassBlock(lx, c);
      if (cls && pyRegionStrict(lx, cls.start, cls.end)) { strict = true; break; }
    }
    // explicit model_json_schema overrides or schema dicts in the decorator handled above
  }
  if (!strict) {
    findings.push(mkFinding("PR-STRICT", tool, "Tool \"" + tool.toolName + "\" input schema is open: no extra=\"forbid\" or additionalProperties: false found.", "Use a Pydantic model with model_config = ConfigDict(extra=\"forbid\") for the tool input, or set additionalProperties: false on the tool schema."));
  }
  return findings;
}

// ---------- file and directory scanning ----------
export function scanSource(src, file) {
  const lang = extname(file) === ".py" ? "py" : "js";
  const lx = lex(src, lang);
  const tools = [];
  const findings = [];
  if (lang === "py") {
    for (const t of scanPy(lx, file)) { tools.push(t); findings.push(...evaluatePyTool(lx, t)); }
  } else {
    for (const t of scanJs(lx, file)) { tools.push(t); findings.push(...evaluateJsTool(lx, t)); }
  }
  const pub = (t) => ({ file: t.file, line: t.line, toolName: t.toolName, pattern: t.pattern });
  findings.sort((a, b) => a.line - b.line || a.ruleId.localeCompare(b.ruleId));
  return { tools: tools.map(pub), findings };
}

async function collectFiles(target, skipDirs) {
  const st = await stat(target);
  if (st.isFile()) return [target];
  if (!st.isDirectory()) throw new UsageError("Not a file or directory: " + target);
  const out = [];
  const walk = async (dir) => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (skipDirs.has(e.name)) continue;
        await walk(p);
      } else if (e.isFile() && SOURCE_EXTENSIONS.has(extname(e.name))) out.push(p);
    }
  };
  await walk(target);
  return out;
}

export async function scanPath(target, options = {}) {
  const abs = resolve(target);
  try { await stat(abs); } catch { throw new UsageError("Path not found: " + target); }
  const skipDirs = new Set(DEFAULT_SKIP_DIRS);
  for (const d of options.ignore || []) if (d) skipDirs.add(d.trim());
  const files = await collectFiles(abs, skipDirs);
  const st = await stat(abs);
  const base = st.isDirectory() ? abs : resolve(abs, "..");
  const tools = [];
  const findings = [];
  for (const f of files) {
    const src = await readFile(f, "utf8");
    const rel = st.isDirectory() ? relative(base, f).split(sep).join("/") : f.split(sep).pop();
    const r = scanSource(src, f);
    for (const t of r.tools) tools.push({ ...t, file: rel });
    for (const x of r.findings) findings.push({ ...x, file: rel });
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));
  const byRule = {};
  for (const id of Object.keys(RULES)) byRule[id] = findings.filter((f) => f.ruleId === id).length;
  let status = findings.length ? "FINDINGS" : "CLEAN";
  if (!tools.length && options.failOnEmpty) status = "EMPTY";
  return {
    tool: "github-mcp-pr-scanner",
    version: VERSION,
    target,
    status,
    filesScanned: files.length,
    toolsFound: tools.length,
    summary: { findings: findings.length, byRule },
    tools,
    findings,
  };
}

export function exitCodeFor(report) {
  return report.status === "CLEAN" ? 0 : 1;
}

const cell = (v) => String(v).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

export function formatText(r) {
  const lines = [];
  for (const f of r.findings) {
    lines.push(f.file + ":" + f.line + "  " + f.ruleId + "  " + f.severity + "  [" + f.toolName + " via " + f.pattern + "]  " + f.message);
    lines.push("    fix: " + f.suggestion);
  }
  if (r.status === "EMPTY") lines.push("No MCP tool registrations found in " + r.target + ".");
  lines.push(r.status + ": " + r.toolsFound + " tool(s) in " + r.filesScanned + " file(s), " + r.findings.length + " finding(s).");
  return lines.join("\n") + "\n";
}

export function formatMarkdown(r) {
  const lines = ["## MCP tool review: github-mcp-pr-scanner", ""];
  const verdict = r.status === "CLEAN" ? "Clean. Every registered MCP tool passes the title, annotations, strict schema, and description checks."
    : r.status === "EMPTY" ? "No MCP tool registrations were found in the scanned path."
    : r.findings.length + " finding(s) to resolve before merge.";
  lines.push("Scanned \`" + r.target + "\`: " + r.filesScanned + " file(s), " + r.toolsFound + " MCP tool(s). " + verdict, "");
  if (r.findings.length) {
    lines.push("| File | Line | Tool | Pattern | Rule | Severity | Message | Suggestion |", "| --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const f of r.findings) lines.push("| " + [f.file, f.line, f.toolName, f.pattern, f.ruleId, f.severity, f.message, f.suggestion].map(cell).join(" | ") + " |");
    lines.push("");
    lines.push("Findings by rule: " + Object.entries(r.summary.byRule).map(([k, v]) => k + " " + v).join(", "));
    lines.push("");
  }
  if (r.tools.length) {
    lines.push("<details><summary>Tools scanned (" + r.tools.length + ")</summary>", "");
    for (const t of r.tools) lines.push("- \`" + t.toolName + "\` at " + t.file + ":" + t.line + " (" + t.pattern + ")");
    lines.push("", "</details>", "");
  }
  return lines.join("\n");
}

export function formatJson(r) {
  return JSON.stringify(r, null, 2) + "\n";
}
