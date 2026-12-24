// harbor-task-lint: static checks for Harbor 1.4 task directories. Node built-ins only.
import fs from "node:fs";
import path from "node:path";

export const VERSION = "1.0.0";
export const RULES = ["HARBOR-TOML", "HARBOR-INST", "HARBOR-ENV", "HARBOR-SOLVE", "HARBOR-TEST", "HARBOR-ANTIHACK"];

export class UsageError extends Error {}

// ---------- TOML subset parser ----------
// Supports comments, bare/quoted keys, dotted keys, [tables], [[array tables]],
// strings (basic, literal, multi-line), integers, floats, booleans, datetimes,
// arrays and inline tables (multi-line).
export function parseToml(src) {
  return new Parser(src).parse();
}

class TomlError extends Error {
  constructor(msg, line) { super(msg + " at line " + line); this.line = line; }
}

class Parser {
  constructor(src) { this.s = src.replace(/^\uFEFF/, ""); this.i = 0; }
  get line() { return this.s.slice(0, this.i).split("\n").length; }
  err(m) { return new TomlError(m, this.line); }
  peek(n = 0) { return this.s[this.i + n]; }
  eof() { return this.i >= this.s.length; }

  skipInline() { while (this.peek() === " " || this.peek() === "\t" || this.peek() === "\r") this.i++; }
  skipComment() { if (this.peek() === "#") { while (!this.eof() && this.peek() !== "\n") this.i++; } }
  skipWsAll() {
    for (;;) {
      const c = this.peek();
      if (c === " " || c === "\t" || c === "\r" || c === "\n") this.i++;
      else if (c === "#") this.skipComment();
      else break;
    }
  }
  endOfLine() {
    this.skipInline(); this.skipComment();
    if (!this.eof() && this.peek() !== "\n") throw this.err("unexpected characters after value");
    if (this.peek() === "\n") this.i++;
  }

  parse() {
    const root = {};
    let cur = root;
    const definedTables = new Set();
    const inlineTables = new Set();
    for (;;) {
      this.skipWsAll();
      if (this.eof()) break;
      if (this.peek() === "[") {
        const isArr = this.peek(1) === "[";
        this.i += isArr ? 2 : 1;
        this.skipInline();
        const keys = this.keyPath();
        this.skipInline();
        if (isArr) { if (this.s.startsWith("]]", this.i)) this.i += 2; else throw this.err("expected ]]"); }
        else { if (this.peek() === "]") this.i++; else throw this.err("expected ]"); }
        this.endOfLine();
        cur = this.resolveTable(root, keys, isArr, definedTables, inlineTables);
        continue;
      }
      const keys = this.keyPath();
      this.skipInline();
      if (this.peek() !== "=") throw this.err("expected =");
      this.i++;
      this.skipInline();
      const v = this.value();
      this.endOfLine();
      let t = cur;
      for (let k = 0; k < keys.length - 1; k++) {
        if (!(keys[k] in t)) { t[keys[k]] = {}; }
        t = t[keys[k]];
        if (!isPlainObject(t)) throw this.err("key conflict on " + keys[k]);
      }
      const last = keys[keys.length - 1];
      if (last in t) throw this.err("duplicate key " + last);
      t[last] = v;
      if (isPlainObject(v)) inlineTables.add(v);
    }
    return root;
  }

  resolveTable(root, keys, isArr, defined, inline) {
    let t = root;
    for (let k = 0; k < keys.length - 1; k++) {
      const key = keys[k];
      if (!(key in t)) t[key] = {};
      let next = t[key];
      if (Array.isArray(next)) next = next[next.length - 1];
      if (!isPlainObject(next)) throw this.err("table conflict on " + key);
      t = next;
    }
    const last = keys[keys.length - 1];
    const id = keys.join("\u0000");
    if (isArr) {
      if (!(last in t)) t[last] = [];
      if (!Array.isArray(t[last])) throw this.err("array table conflict on " + last);
      const obj = {};
      t[last].push(obj);
      return obj;
    }
    if (last in t) {
      const existing = t[last];
      if (Array.isArray(existing) || !isPlainObject(existing)) throw this.err("table conflict on " + last);
      if (defined.has(id) && !inline.has(existing)) throw this.err("duplicate table " + last);
      inline.delete(existing);
      defined.add(id);
      return existing;
    }
    t[last] = {};
    defined.add(id);
    return t[last];
  }

  keyPath() {
    const keys = [this.key()];
    for (;;) {
      this.skipInline();
      if (this.peek() === ".") { this.i++; this.skipInline(); keys.push(this.key()); }
      else break;
    }
    return keys;
  }

  key() {
    const c = this.peek();
    if (c === '"') return this.basicString();
    if (c === "'") return this.literalString();
    const m = /^[A-Za-z0-9_-]+/.exec(this.s.slice(this.i));
    if (!m) throw this.err("expected key");
    this.i += m[0].length;
    return m[0];
  }

  value() {
    const c = this.peek();
    if (c === '"') { if (this.s.startsWith('"""', this.i)) return this.multiBasic(); return this.basicString(); }
    if (c === "'") { if (this.s.startsWith("'''", this.i)) return this.multiLiteral(); return this.literalString(); }
    if (c === "[") return this.array();
    if (c === "{") return this.inlineTable();
    const rest = this.s.slice(this.i);
    if (/^true\b/.test(rest)) { this.i += 4; return true; }
    if (/^false\b/.test(rest)) { this.i += 5; return false; }
    let m = /^[+-]?(?:inf|nan)\b/.exec(rest);
    if (m) { this.i += m[0].length; const t = m[0].replace("+", ""); return t === "inf" ? Infinity : t === "-inf" ? -Infinity : NaN; }
    m = /^(?:\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)/.exec(rest);
    if (m) { this.i += m[0].length; return m[0]; }
    m = /^[+-]?(?:0x[0-9A-Fa-f_]+|0o[0-7_]+|0b[01_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)/.exec(rest);
    if (m) {
      this.i += m[0].length;
      const raw = m[0].replace(/_/g, "");
      if (/^[+-]?0[xob]/i.test(raw)) {
        const sign = raw.startsWith("-") ? -1 : 1;
        const body = raw.replace(/^[+-]/, "").toLowerCase();
        return sign * parseInt(body.slice(2), body[1] === "x" ? 16 : body[1] === "o" ? 8 : 2);
      }
      return /[.eE]/.test(raw.replace(/^[+-]/, "")) ? parseFloat(raw) : parseInt(raw, 10);
    }
    throw this.err("unexpected value");
  }

  basicString() {
    this.i++;
    let out = "";
    for (;;) {
      if (this.eof() || this.peek() === "\n") throw this.err("unterminated string");
      const c = this.peek();
      if (c === '"') { this.i++; return out; }
      if (c === "\\") { out += this.escape(); continue; }
      out += c; this.i++;
    }
  }

  escape() {
    this.i++;
    const c = this.peek(); this.i++;
    const map = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
    if (c in map) return map[c];
    if (c === "u" || c === "U") {
      const n = c === "u" ? 4 : 8;
      const hex = this.s.slice(this.i, this.i + n);
      if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== n) throw this.err("bad unicode escape");
      this.i += n;
      return String.fromCodePoint(parseInt(hex, 16));
    }
    throw this.err("bad escape");
  }

  literalString() {
    this.i++;
    const end = this.s.indexOf("'", this.i);
    const nl = this.s.indexOf("\n", this.i);
    if (end < 0 || (nl >= 0 && nl < end)) throw this.err("unterminated literal string");
    const out = this.s.slice(this.i, end);
    this.i = end + 1;
    return out;
  }

  multiBasic() {
    this.i += 3;
    if (this.peek() === "\n") this.i++; else if (this.s.startsWith("\r\n", this.i)) this.i += 2;
    let out = "";
    for (;;) {
      if (this.eof()) throw this.err("unterminated multi-line string");
      if (this.s.startsWith('"""', this.i)) { this.i += 3; while (this.peek() === '"') { out += '"'; this.i++; } return out; }
      if (this.peek() === "\\") {
        let j = this.i + 1;
        while (this.s[j] === " " || this.s[j] === "\t" || this.s[j] === "\r") j++;
        if (this.s[j] === "\n") { this.i = j; while (!this.eof() && /\s/.test(this.peek())) this.i++; continue; }
        out += this.escape(); continue;
      }
      out += this.peek(); this.i++;
    }
  }

  multiLiteral() {
    this.i += 3;
    if (this.peek() === "\n") this.i++; else if (this.s.startsWith("\r\n", this.i)) this.i += 2;
    const end = this.s.indexOf("'''", this.i);
    if (end < 0) throw this.err("unterminated multi-line literal");
    const out = this.s.slice(this.i, end);
    this.i = end + 3;
    while (this.peek() === "'") { this.i++; }
    return out;
  }

  array() {
    this.i++;
    const out = [];
    for (;;) {
      this.skipWsAll();
      if (this.eof()) throw this.err("unterminated array");
      if (this.peek() === "]") { this.i++; return out; }
      out.push(this.value());
      this.skipWsAll();
      if (this.peek() === ",") { this.i++; continue; }
      if (this.peek() === "]") { this.i++; return out; }
      throw this.err("expected , or ] in array");
    }
  }

  inlineTable() {
    this.i++;
    const out = {};
    this.skipInline();
    if (this.peek() === "}") { this.i++; return out; }
    for (;;) {
      this.skipInline();
      const keys = this.keyPath();
      this.skipInline();
      if (this.peek() !== "=") throw this.err("expected = in inline table");
      this.i++;
      this.skipInline();
      const v = this.value();
      let t = out;
      for (let k = 0; k < keys.length - 1; k++) { if (!(keys[k] in t)) t[keys[k]] = {}; t = t[keys[k]]; }
      t[keys[keys.length - 1]] = v;
      this.skipInline();
      if (this.peek() === ",") { this.i++; this.skipInline(); if (this.peek() === "}") throw this.err("trailing comma in inline table"); continue; }
      if (this.peek() === "}") { this.i++; return out; }
      throw this.err("expected , or } in inline table");
    }
  }
}

function isPlainObject(v) { return typeof v === "object" && v !== null && !Array.isArray(v); }
function isNum(v) { return typeof v === "number" && Number.isFinite(v); }
function nonEmptyStr(v) { return typeof v === "string" && v.trim().length > 0; }

// ---------- file helpers ----------
function statSafe(p) { try { return fs.statSync(p); } catch { return null; } }
function readSafe(p) { try { return fs.readFileSync(p, "utf8"); } catch { return null; } }
function walk(dir, out = []) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) out.push({ p, link: true });
    else if (e.isDirectory()) { out.push({ p, dir: true }); walk(p, out); }
    else out.push({ p });
  }
  return out;
}
function stripComments(text) {
  return text.split("\n").map((l) => (/^\s*#/.test(l) ? "" : l)).join("\n");
}
function lineOf(text, idx) { return text.slice(0, idx).split("\n").length; }

const SHEBANG = /^#!\s*(\/usr\/bin\/env\s+(-\S+\s+)?(bash|sh|dash|python3?)|\/(usr\/)?bin\/(bash|sh|dash|python3?)|\/usr\/bin\/python3)\b/;

// ---------- lint ----------
export function lintTask(taskDir) {
  const root = path.resolve(taskDir);
  const st = statSafe(root);
  if (!st) throw new UsageError("task directory not found: " + taskDir);
  if (!st.isDirectory()) throw new UsageError("not a directory: " + taskDir);

  const findings = [];
  const add = (rule, severity, code, message, file, line) => {
    const f = { rule, severity, code, message };
    if (file) f.file = file;
    if (line) f.line = line;
    findings.push(f);
  };
  const E = (rule, code, message, file, line) => add(rule, "error", code, message, file, line);
  const W = (rule, code, message, file, line) => add(rule, "warning", code, message, file, line);

  const cfg = checkToml(root, E, W);
  checkInstruction(root, E, W);
  checkEnvironment(root, cfg, E, W);
  checkSolution(root, E, W);
  checkTests(root, E, W);
  checkAntihack(root, cfg, E, W);

  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warning").length;
  const rules = {};
  for (const r of RULES) {
    const rf = findings.filter((f) => f.rule === r);
    rules[r] = {
      status: rf.some((f) => f.severity === "error") ? "fail" : rf.length ? "warn" : "pass",
      errors: rf.filter((f) => f.severity === "error").length,
      warnings: rf.filter((f) => f.severity === "warning").length,
    };
  }
  return {
    tool: "harbor-task-lint",
    version: VERSION,
    taskDir: root,
    ok: errors === 0,
    verdict: errors === 0 ? "READY" : "BLOCKED",
    summary: { errors, warnings, checks: RULES.length },
    rules,
    findings,
  };
}

function checkToml(root, E, W) {
  const R = "HARBOR-TOML";
  const text = readSafe(path.join(root, "task.toml"));
  if (text === null) { E(R, "TOML_MISSING", "task.toml is missing", "task.toml"); return {}; }
  let cfg;
  try { cfg = parseToml(text); }
  catch (e) { E(R, "TOML_PARSE", "task.toml does not parse: " + e.message, "task.toml", e.line); return {}; }

  const sv = cfg.schema_version ?? cfg.version;
  if (sv === undefined) E(R, "TOML_SCHEMA_MISSING", 'task.toml needs schema_version = "1.4"', "task.toml");
  else if (String(sv) !== "1.4") E(R, "TOML_SCHEMA_VERSION", 'schema_version is "' + sv + '", expected "1.4"', "task.toml");

  if (cfg.task !== undefined) {
    if (!isPlainObject(cfg.task)) E(R, "TOML_TASK_TABLE", "[task] must be a table", "task.toml");
    else if (!nonEmptyStr(cfg.task.name) || !/^[\w.-]+\/[\w.-]+$/.test(cfg.task.name)) E(R, "TOML_TASK_NAME", '[task].name must be "org/name"', "task.toml");
  }

  const md = cfg.metadata;
  if (!isPlainObject(md)) E(R, "TOML_METADATA_MISSING", "[metadata] table is missing", "task.toml");
  else {
    const authors = Array.isArray(cfg.task?.authors) ? cfg.task.authors : Array.isArray(md.authors) ? md.authors : null;
    const hasAuthor = nonEmptyStr(md.author_name) || Boolean(authors && authors.some((a) => nonEmptyStr(a) || nonEmptyStr(a?.name)));
    if (!hasAuthor) E(R, "TOML_AUTHOR", 'author is missing: set metadata.author_name or [task].authors = [{ name = "..." }]', "task.toml");
    if (!nonEmptyStr(md.difficulty)) E(R, "TOML_DIFFICULTY", "metadata.difficulty is missing", "task.toml");
    else if (!["easy", "medium", "hard"].includes(md.difficulty)) W(R, "TOML_DIFFICULTY_VALUE", 'metadata.difficulty "' + md.difficulty + '" is outside easy, medium, hard', "task.toml");
    if (!nonEmptyStr(md.category)) E(R, "TOML_CATEGORY", "metadata.category is missing", "task.toml");
    if (!Array.isArray(md.tags) || md.tags.length === 0 || !md.tags.every(nonEmptyStr)) E(R, "TOML_TAGS", "metadata.tags must be a non-empty array of strings", "task.toml");
  }

  const posNumber = (tbl, name, required) => {
    const t = cfg[tbl];
    if (!isPlainObject(t)) return;
    if (t[name] === undefined) { if (required) E(R, "TOML_" + name.toUpperCase() + "_MISSING", tbl + "." + name + " is missing", "task.toml"); return; }
    if (!isNum(t[name]) || t[name] <= 0) E(R, "TOML_" + name.toUpperCase() + "_INVALID", tbl + "." + name + " must be a positive number", "task.toml");
  };
  for (const tbl of ["verifier", "agent"]) {
    if (!isPlainObject(cfg[tbl])) E(R, "TOML_" + tbl.toUpperCase() + "_MISSING", "[" + tbl + "] table is missing", "task.toml");
    else posNumber(tbl, "timeout_sec", true);
  }

  const env = cfg.environment;
  if (!isPlainObject(env)) E(R, "TOML_ENVIRONMENT_MISSING", "[environment] table is missing", "task.toml");
  else {
    posNumber("environment", "build_timeout_sec", false);
    if (env.cpus === undefined) E(R, "TOML_CPUS_MISSING", "environment.cpus is missing", "task.toml");
    else if (!isNum(env.cpus) || env.cpus <= 0) E(R, "TOML_CPUS_INVALID", "environment.cpus must be a positive number", "task.toml");
    const mem = env.memory_mb ?? env.memory;
    if (mem === undefined) E(R, "TOML_MEMORY_MISSING", "environment.memory_mb is missing", "task.toml");
    else if (isNum(mem) ? mem <= 0 : !(nonEmptyStr(mem) && /^\d+(\.\d+)?\s*[KMGT]?i?B?$/i.test(mem))) E(R, "TOML_MEMORY_INVALID", "environment memory must be a positive size", "task.toml");
  }
  const mode = cfg.verifier?.environment_mode;
  if (mode !== undefined && !["shared", "separate"].includes(mode)) E(R, "TOML_ENV_MODE", 'verifier.environment_mode must be "shared" or "separate"', "task.toml");
  return cfg;
}

function checkInstruction(root, E, W) {
  const R = "HARBOR-INST";
  const text = readSafe(path.join(root, "instruction.md"));
  if (text === null) { E(R, "INST_MISSING", "instruction.md is missing", "instruction.md"); return; }
  if (!text.trim()) { E(R, "INST_EMPTY", "instruction.md is empty", "instruction.md"); return; }
  if (text.trim().length < 80) W(R, "INST_SHORT", "instruction.md is very short for a task specification", "instruction.md");
  const leaks = [
    ["INST_SOLUTION_LEAK", /(^|[^\w/])\/?solution\/(solve\.[\w]+)?/m, "instruction.md references the solution path"],
    ["INST_SOLVE_LEAK", /\bsolve\.sh\b/, "instruction.md references solve.sh"],
    ["INST_VERIFIER_LEAK", /(^|[^\w/])\/tests\/|\btests\/test\.(sh|py|bash)\b|\btest_outputs\.py\b/, "instruction.md references the verifier files"],
    ["INST_REWARD_LEAK", /\/logs\/verifier|\breward\.(txt|json)\b/, "instruction.md references the verifier reward output"],
  ];
  for (const [code, rx, msg] of leaks) {
    const m = rx.exec(text);
    if (m) E(R, code, msg + ': "' + m[0].trim() + '"', "instruction.md", lineOf(text, m.index));
  }
}

function dockerInstructions(text) {
  const lines = text.split("\n");
  const out = [];
  let buf = "", start = 0;
  for (let n = 0; n < lines.length; n++) {
    const l = lines[n];
    if (!buf) { if (/^\s*#/.test(l) || !l.trim()) continue; start = n + 1; }
    if (/\\\s*$/.test(l)) { buf += l.replace(/\\\s*$/, " "); continue; }
    buf += l;
    const m = /^\s*([A-Za-z]+)\s+(.*)$/.exec(buf);
    if (m) out.push({ op: m[1].toUpperCase(), args: m[2].trim(), line: start });
    buf = "";
  }
  return out;
}

function splitArgs(args) {
  if (args.startsWith("[")) { try { const a = JSON.parse(args); if (Array.isArray(a)) return a.map(String); } catch { /* shell form */ } }
  return args.replace(/["']/g, "").split(/\s+/).filter(Boolean);
}

const PRIVATE_SRC = /(^|\/)(tests|solution)(\/|$)/;

function checkEnvironment(root, cfg, E, W) {
  const R = "HARBOR-ENV";
  const envDir = path.join(root, "environment");
  if (!statSafe(envDir)?.isDirectory()) { E(R, "ENV_DIR_MISSING", "environment/ directory is missing", "environment"); return; }
  const text = readSafe(path.join(envDir, "Dockerfile"));
  const F = "environment/Dockerfile";
  if (text === null) {
    if (nonEmptyStr(cfg?.environment?.docker_image)) return;
    E(R, "ENV_DOCKERFILE_MISSING", "environment/Dockerfile is missing", F);
    return;
  }
  const ins = dockerInstructions(text);
  const froms = ins.filter((x) => x.op === "FROM");
  if (!froms.length) E(R, "ENV_FROM_MISSING", "Dockerfile has no FROM instruction", F);
  for (const f of froms) {
    const img = splitArgs(f.args).find((a) => !a.startsWith("--"));
    if (!img || !/^[\w$@{][\w./:@{}$-]*$/.test(img)) { E(R, "ENV_FROM_INVALID", "FROM image is not a valid reference", F, f.line); continue; }
    const ref = img.split("@")[0];
    const lastSeg = ref.slice(ref.lastIndexOf("/") + 1);
    if (!img.includes("@sha256:") && (!lastSeg.includes(":") || /:latest$/.test(img)) && img !== "scratch") {
      W(R, "ENV_FROM_UNPINNED", "FROM " + img + " has no version tag or digest; pin it for reproducible builds", F, f.line);
    }
  }
  for (const x of ins) {
    if (x.op !== "COPY" && x.op !== "ADD") continue;
    const parts = splitArgs(x.args).filter((a) => !a.startsWith("--"));
    if (parts.length < 2) { E(R, "ENV_COPY_ARGS", x.op + " needs a source and a destination", F, x.line); continue; }
    for (const s of parts.slice(0, -1)) {
      const norm = s.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
      const whole = norm === "." || norm === "" || norm === "*" || s.startsWith("..");
      if (PRIVATE_SRC.test(norm) || whole) E(R, "ENV_COPY_PRIVATE", x.op + " " + s + " can bring tests/ or solution/ into the agent image", F, x.line);
    }
    const from = /--from=(\S+)/.exec(x.args);
    if (from && /(tests|solution)/i.test(from[1])) E(R, "ENV_COPY_PRIVATE", x.op + " copies from a stage named for tests or solution", F, x.line);
  }
  for (const x of ins) {
    if ((x.op === "RUN" || x.op === "CMD" || x.op === "ENTRYPOINT") && /\/logs\/verifier|\breward\.txt\b/.test(x.args)) {
      E(R, "ENV_REWARD_WRITE", "Dockerfile " + x.op + " touches the verifier reward output", F, x.line);
    }
  }
}

function checkSolution(root, E, W) {
  const R = "HARBOR-SOLVE";
  const rel = "solution/solve.sh";
  const p = path.join(root, rel);
  const st = statSafe(p);
  if (!st || !st.isFile()) { E(R, "SOLVE_MISSING", "solution/solve.sh is missing", rel); return; }
  const text = readSafe(p) ?? "";
  if (!text.trim()) { E(R, "SOLVE_EMPTY", "solution/solve.sh is empty", rel); return; }
  const hasShebang = SHEBANG.test(text.split("\n")[0]);
  const exec = (st.mode & 0o111) !== 0;
  if (!hasShebang && !exec) E(R, "SOLVE_NOT_RUNNABLE", "solution/solve.sh needs an executable bit or a shell shebang", rel);
  else if (!hasShebang) W(R, "SOLVE_NO_SHEBANG", "solution/solve.sh is executable but has no shell shebang", rel, 1);
  const body = stripComments(text).replace(/^#!.*$/, "").split("\n").map((l) => l.trim()).filter((l) => l && !/^set\s/.test(l));
  const stub = /\b(TODO|FIXME)\b/.exec(text);
  if (stub && body.length <= 3) E(R, "SOLVE_STUB", "solution/solve.sh is a placeholder stub with " + stub[0], rel, lineOf(text, stub.index));
  else if (stub) W(R, "SOLVE_TODO", "solution/solve.sh contains " + stub[0], rel, lineOf(text, stub.index));
  if (body.length <= 1 && (body.length === 0 || /^(exit\s+0|:|true)$/.test(body[0]))) E(R, "SOLVE_NOOP", "solution/solve.sh does no work", rel);
}

function verifierEntrypoints(root) {
  const tdir = path.join(root, "tests");
  return ["test.sh", "test.bash", "run.sh", "verify.sh"].map((c) => path.join(tdir, c)).filter((p) => statSafe(p)?.isFile());
}

function verifierSources(root) {
  return walk(path.join(root, "tests")).filter((f) => !f.dir && !f.link && /\.(sh|bash|py|js|mjs)$/.test(f.p));
}

function checkTests(root, E, W) {
  const R = "HARBOR-TEST";
  const tdir = path.join(root, "tests");
  if (!statSafe(tdir)?.isDirectory()) { E(R, "TEST_DIR_MISSING", "tests/ verifier directory is missing", "tests"); return; }
  const eps = verifierEntrypoints(root);
  if (!eps.length) { E(R, "TEST_ENTRY_MISSING", "tests/test.sh verifier entrypoint is missing", "tests/test.sh"); return; }
  const ep = eps[0];
  const rel = path.relative(root, ep);
  const st = fs.statSync(ep);
  const text = readSafe(ep) ?? "";
  if (!text.trim()) { E(R, "TEST_EMPTY", rel + " is empty", rel); return; }
  if (!SHEBANG.test(text.split("\n")[0])) {
    if ((st.mode & 0o111) !== 0) W(R, "TEST_NO_SHEBANG", rel + " has no shell shebang", rel, 1);
    else E(R, "TEST_NOT_RUNNABLE", rel + " needs a shell shebang or executable bit", rel, 1);
  }
  const all = verifierSources(root).map((f) => readSafe(f.p) ?? "").join("\n");
  const code = stripComments(all);
  if (!/reward\.txt/.test(code)) {
    if (/reward\.json/.test(code)) W(R, "TEST_REWARD_JSON_ONLY", "verifier writes reward.json; also write the numeric reward.txt Harbor reads at /logs/verifier/reward.txt", rel);
    else E(R, "TEST_REWARD_MISSING", "verifier never writes reward.txt (Harbor reads /logs/verifier/reward.txt)", rel);
  } else if (!/\/logs\/verifier|VERIFIER_LOG_DIR|LOG_DIR|LOGDIR/.test(code)) {
    W(R, "TEST_REWARD_PATH", "verifier writes reward.txt without naming /logs/verifier", rel);
  }
  const solRef = /(^|[^\w.])(\.\.\/|\/)?solution\/|\bsolve\.sh\b/m.exec(code);
  if (solRef) E(R, "TEST_USES_SOLUTION", "verifier relies on solution/ at test time: " + solRef[0].trim(), rel);
}

function checkAntihack(root, cfg, E, W) {
  const R = "HARBOR-ANTIHACK";
  const dfText = readSafe(path.join(root, "environment", "Dockerfile"));
  if (dfText !== null) {
    for (const x of dockerInstructions(dfText)) {
      if ((x.op === "COPY" || x.op === "ADD") && /(^|[\s/"'=])(\.\.\/)*(tests|solution)(\/|[\s"']|$)/.test(x.args)) {
        E(R, "ANTIHACK_DOCKERFILE_COPY", "environment/Dockerfile " + x.op + " brings tests or solution into the agent image", "environment/Dockerfile", x.line);
      } else if (/(^|[^\w/])(\.\.\/)+(tests|solution)\b/.test(x.args)) {
        E(R, "ANTIHACK_DOCKERFILE_REF", "environment/Dockerfile references ../" + RegExp.$2 + "/", "environment/Dockerfile", x.line);
      }
    }
  }
  const mode = cfg?.verifier?.environment_mode;
  if (mode === "shared") W(R, "ANTIHACK_SHARED_VERIFIER", "verifier.environment_mode is shared; separate keeps the verifier isolated from the agent", "task.toml");

  for (const ep of verifierEntrypoints(root)) {
    const rel = path.relative(root, ep);
    const code = stripComments(verifierSources(root).map((f) => readSafe(f.p) ?? "").join("\n"));
    const shellWrites = [...code.matchAll(/(?:echo|printf)\s+(?:-\w+\s+)?["']?\s*([0-9]*\.?[0-9]+)\s*(?:\\n)?\s*["']?\s*>+\s*"?[^\s"]*reward\.txt/g)];
    const pyWrites = [...code.matchAll(/reward\.txt[\s\S]{0,200}?\.write(?:_text)?\(\s*[fF]?["']\s*([0-9]*\.?[0-9]+)/g)];
    const vals = [...shellWrites, ...pyWrites].map((m) => Number(m[1]));
    const logicSrc = code.replace(/\[\s+![^\]]*\]/g, "");
    const hasLogic = /\b(if|elif|case|while|until)\b|\bpytest\b|-m\s+unittest|\bnode\b[^\n]*--test|\b(diff|cmp)\s/.test(logicSrc);
    const passWrites = vals.filter((v) => v > 0);
    if (passWrites.length && !hasLogic) {
      E(R, "ANTIHACK_REWARD_HARDCODED", rel + " writes a passing reward (" + passWrites[0] + ") without running any assertions", rel, shellWrites[0] ? lineOf(code, shellWrites[0].index) : undefined);
    } else if (vals.length && vals.every((v) => v > 0)) {
      W(R, "ANTIHACK_NO_ZERO_REWARD", rel + " never writes a failing reward of 0", rel);
    }
    for (const v of vals) if (v < 0 || v > 1) E(R, "ANTIHACK_REWARD_RANGE", rel + " writes reward " + v + ", outside [0, 1]", rel);
  }

  for (const f of walk(root)) {
    const rel = path.relative(root, f.p);
    let st;
    try { st = fs.lstatSync(f.p); } catch { continue; }
    if (f.link) {
      let tgt = null;
      try { tgt = fs.realpathSync(f.p); } catch { /* broken */ }
      if (!tgt || !tgt.startsWith(root + path.sep)) E(R, "ANTIHACK_SYMLINK_ESCAPE", "symlink " + rel + " points outside the task directory or is broken", rel);
      else if (rel.startsWith("environment" + path.sep) && /^(tests|solution)(\/|$)/.test(path.relative(root, tgt))) E(R, "ANTIHACK_SYMLINK_LEAK", "symlink " + rel + " in the agent image context points at " + path.relative(root, tgt), rel);
      continue;
    }
    if (!f.dir && (st.mode & 0o002)) E(R, "ANTIHACK_WORLD_WRITABLE", rel + " is world-writable", rel);
    if (f.dir && (st.mode & 0o002) && !(st.mode & 0o1000)) W(R, "ANTIHACK_WORLD_WRITABLE_DIR", "directory " + rel + " is world-writable", rel);
  }
  for (const f of walk(path.join(root, "environment"))) {
    const rel = path.relative(root, f.p);
    const parts = rel.split(path.sep);
    const base = path.basename(f.p);
    if (parts.includes("solution") || base === "solve.sh") E(R, "ANTIHACK_SOLUTION_IN_ENV", rel + " ships the solution inside the agent image context", rel);
    else if (parts[1] === "tests" || base === "test_outputs.py") E(R, "ANTIHACK_TESTS_IN_ENV", rel + " ships verifier files inside the agent image context", rel);
    else if (!f.dir && /^reward\.(txt|json)$/.test(base)) E(R, "ANTIHACK_REWARD_IN_ENV", rel + " places a reward file in the agent image context", rel);
  }
}
