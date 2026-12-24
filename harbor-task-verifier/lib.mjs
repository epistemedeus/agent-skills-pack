// harbor-task-verifier: zero-dependency Harbor 1.4 task and anti-reward-hacking verifier.
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

export const VERSION = "0.9.0";
export const TOOL = "harbor-task-verifier";
export const HARBOR_SCHEMA = "1.4";

// ---------------------------------------------------------------------------
// Minimal TOML parser (strings, numbers, booleans, arrays, inline tables,
// tables, arrays of tables, dotted keys, datetimes kept as strings).
// ---------------------------------------------------------------------------
export class TomlError extends Error {}

class P {
  constructor(src) { this.s = src; this.i = 0; this.line = 1; }
  err(msg) { return new TomlError(msg + " at line " + this.line); }
  eof() { return this.i >= this.s.length; }
  ch(o = 0) { return this.s[this.i + o]; }
  adv() { const c = this.s[this.i++]; if (c === "\n") this.line++; return c; }
  skipInline() { while (!this.eof() && (this.ch() === " " || this.ch() === "\t" || this.ch() === "\r")) this.i++; }
  skipComment() { if (this.ch() === "#") { while (!this.eof() && this.ch() !== "\n") this.i++; } }
  skipWsAll() {
    for (;;) {
      const c = this.ch();
      if (c === " " || c === "\t" || c === "\r" || c === "\n") { this.adv(); continue; }
      if (c === "#") { this.skipComment(); continue; }
      break;
    }
  }
  endOfStatement() {
    this.skipInline(); this.skipComment(); this.skipInline();
    if (this.eof()) return;
    if (this.ch() === "\n") { this.adv(); return; }
    throw this.err("Unexpected character " + JSON.stringify(this.ch()));
  }
  basicString(multi) {
    let out = "";
    const end = multi ? '"""' : '"';
    if (multi && this.ch() === "\n") this.adv();
    for (;;) {
      if (this.eof()) throw this.err("Unterminated string");
      if (this.s.startsWith(end, this.i)) {
        this.i += end.length;
        if (multi) { // allow up to two extra quotes before the closing delimiter
          let extra = 0;
          while (this.ch() === '"' && extra < 2) { out += '"'; this.i++; extra++; }
        }
        return out;
      }
      const c = this.adv();
      if (!multi && c === "\n") throw this.err("Newline in basic string");
      if (c !== "\\") { out += c; continue; }
      const e = this.adv();
      const map = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
      if (e in map) { out += map[e]; continue; }
      if (e === "u" || e === "U") {
        const n = e === "u" ? 4 : 8;
        const hex = this.s.slice(this.i, this.i + n);
        if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== n) throw this.err("Bad unicode escape");
        this.i += n; out += String.fromCodePoint(parseInt(hex, 16)); continue;
      }
      if (multi && (e === "\n" || e === " " || e === "\t" || e === "\r")) {
        // line-ending backslash trims following whitespace and newlines
        let j = this.i - 1;
        while (j < this.s.length && /[ \t\r\n]/.test(this.s[j])) { if (this.s[j] === "\n") this.line++; j++; }
        if (j === this.i - 1 && e !== "\n") throw this.err("Unknown escape \\" + e);
        this.i = j; continue;
      }
      throw this.err("Unknown escape \\" + e);
    }
  }
  literalString(multi) {
    const end = multi ? "'''" : "'";
    if (multi && this.ch() === "\n") this.adv();
    const start = this.i;
    const idx = this.s.indexOf(end, this.i);
    if (idx < 0) throw this.err("Unterminated literal string");
    const body = this.s.slice(start, idx);
    if (!multi && body.includes("\n")) throw this.err("Newline in literal string");
    this.line += (body.match(/\n/g) || []).length;
    this.i = idx + end.length;
    return body;
  }
  key() {
    this.skipInline();
    const c = this.ch();
    if (c === '"') { this.i++; return this.basicString(false); }
    if (c === "'") { this.i++; return this.literalString(false); }
    const m = /^[A-Za-z0-9_-]+/.exec(this.s.slice(this.i));
    if (!m) throw this.err("Expected a key");
    this.i += m[0].length;
    return m[0];
  }
  keyPath() {
    const parts = [this.key()];
    for (;;) {
      this.skipInline();
      if (this.ch() !== ".") return parts;
      this.i++;
      parts.push(this.key());
    }
  }
  value() {
    this.skipInline();
    const c = this.ch();
    if (c === undefined) throw this.err("Expected a value");
    if (this.s.startsWith('"""', this.i)) { this.i += 3; return this.basicString(true); }
    if (c === '"') { this.i++; return this.basicString(false); }
    if (this.s.startsWith("'''", this.i)) { this.i += 3; return this.literalString(true); }
    if (c === "'") { this.i++; return this.literalString(false); }
    if (c === "[") return this.array();
    if (c === "{") return this.inlineTable();
    if (this.s.startsWith("true", this.i) && !/[\w-]/.test(this.s[this.i + 4] || "")) { this.i += 4; return true; }
    if (this.s.startsWith("false", this.i) && !/[\w-]/.test(this.s[this.i + 5] || "")) { this.i += 5; return false; }
    // bare token: number or datetime
    const m = /^[^\s,\]}#]+/.exec(this.s.slice(this.i));
    if (!m) throw this.err("Expected a value");
    const tok = m[0];
    this.i += tok.length;
    return parseScalar(tok, this);
  }
  array() {
    this.i++;
    const arr = [];
    for (;;) {
      this.skipWsAll();
      if (this.eof()) throw this.err("Unterminated array");
      if (this.ch() === "]") { this.i++; return arr; }
      arr.push(this.value());
      this.skipWsAll();
      if (this.ch() === ",") { this.i++; continue; }
      if (this.ch() === "]") { this.i++; return arr; }
      throw this.err("Expected , or ] in array");
    }
  }
  inlineTable() {
    this.i++;
    const obj = {};
    this.skipInline();
    if (this.ch() === "}") { this.i++; return obj; }
    for (;;) {
      const kp = this.keyPath();
      this.skipInline();
      if (this.ch() !== "=") throw this.err("Expected = in inline table");
      this.i++;
      assign(obj, kp, this.value(), this);
      this.skipInline();
      if (this.ch() === ",") { this.i++; this.skipInline(); continue; }
      if (this.ch() === "}") { this.i++; return obj; }
      throw this.err("Expected , or } in inline table");
    }
  }
}

const isTable = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function parseScalar(tok, p) {
  const t = tok.replace(/_/g, "");
  if (/^[+-]?\d+$/.test(t)) return Number(t);
  if (/^0x[0-9a-fA-F]+$/.test(t)) return parseInt(t, 16);
  if (/^0o[0-7]+$/.test(t)) return parseInt(t.slice(2), 8);
  if (/^0b[01]+$/.test(t)) return parseInt(t.slice(2), 2);
  if (/^[+-]?(\d+\.\d*|\.\d+|\d+)([eE][+-]?\d+)?$/.test(t) && /[.eE]/.test(t)) return Number(t);
  if (/^[+-]?(inf|nan)$/.test(t)) return t.endsWith("nan") ? NaN : (t.startsWith("-") ? -Infinity : Infinity);
  if (/^\d{4}-\d{2}-\d{2}([Tt ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?([Zz]|[+-]\d{2}:\d{2})?)?$/.test(tok) || /^\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(tok)) return tok;
  throw p.err("Invalid value " + JSON.stringify(tok));
}

function assign(obj, kp, val, p) {
  let cur = obj;
  for (let k = 0; k < kp.length - 1; k++) {
    const key = kp[k];
    if (!(key in cur)) cur[key] = {};
    if (!isTable(cur[key])) throw p.err("Key " + kp.join(".") + " conflicts with an existing value");
    cur = cur[key];
  }
  const last = kp[kp.length - 1];
  if (last in cur) throw p.err("Duplicate key " + kp.join("."));
  cur[last] = val;
}

export function parseToml(src) {
  const p = new P(src.charCodeAt(0) === 0xfeff ? src.slice(1) : src);
  const root = {};
  let current = root;
  const declared = new Set(); // tables explicitly declared with [x]
  const pathKey = (arr) => arr.map((k) => JSON.stringify(k)).join(".");
  const arrayTables = new Set();
  for (;;) {
    p.skipWsAll();
    if (p.eof()) break;
    if (p.ch() === "[") {
      const isArr = p.ch(1) === "[";
      p.i += isArr ? 2 : 1;
      const kp = p.keyPath();
      p.skipInline();
      const close = isArr ? "]]" : "]";
      if (!p.s.startsWith(close, p.i)) throw p.err("Expected " + close);
      p.i += close.length;
      let cur = root;
      for (let k = 0; k < kp.length - 1; k++) {
        const key = kp[k];
        if (!(key in cur)) cur[key] = {};
        let nxt = cur[key];
        if (Array.isArray(nxt)) {
          if (!arrayTables.has(pathKey(kp.slice(0, k + 1)))) throw p.err("Key " + kp.join(".") + " conflicts with an array");
          nxt = nxt[nxt.length - 1];
        }
        if (!isTable(nxt)) throw p.err("Key " + kp.join(".") + " conflicts with an existing value");
        cur = nxt;
      }
      const last = kp[kp.length - 1];
      const pk = pathKey(kp);
      if (isArr) {
        if (last in cur && !Array.isArray(cur[last])) throw p.err("Array of tables " + kp.join(".") + " conflicts");
        if (!(last in cur)) cur[last] = [];
        arrayTables.add(pk);
        const t = {};
        cur[last].push(t);
        current = t;
      } else {
        if (last in cur) {
          if (!isTable(cur[last]) || declared.has(pk)) throw p.err("Table " + kp.join(".") + " redefined or conflicts");
        } else cur[last] = {};
        declared.add(pk);
        current = cur[last];
      }
      p.endOfStatement();
      continue;
    }
    const kp = p.keyPath();
    p.skipInline();
    if (p.ch() !== "=") throw p.err("Expected = after key");
    p.i++;
    assign(current, kp, p.value(), p);
    p.endOfStatement();
  }
  return root;
}

// ---------------------------------------------------------------------------
// Task inspection
// ---------------------------------------------------------------------------
async function readIfFile(p) {
  try {
    const st = await stat(p);
    if (!st.isFile()) return null;
    return await readFile(p, "utf8");
  } catch { return null; }
}

async function walk(dir, base = dir, out = []) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walk(full, base, out);
    else if (e.isFile()) out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

const isPosNum = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;

function dockerInstructions(text) {
  // Join line continuations, drop comments.
  const joined = text.replace(/\\\r?\n/g, " ");
  const out = [];
  for (const raw of joined.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([A-Za-z]+)\s+(.*)$/.exec(line);
    if (m) out.push({ op: m[1].toUpperCase(), args: m[2].trim() });
  }
  return out;
}

function copySources(args) {
  let a = args.replace(/--[\w-]+(=\S+)?/g, " ").trim();
  if (a.startsWith("[")) {
    try { const arr = JSON.parse(a); return arr.slice(0, -1).map(String); } catch { /* fall through */ }
  }
  const parts = a.split(/\s+/).filter(Boolean);
  return parts.slice(0, -1);
}

const HIDDEN_DIRS = /(^|\/|\.\.\/)(solution|tests)(\/|$)/;

function extractAssertions(testText) {
  const frags = new Set();
  // Exact expected values count only when they are phrases or output lines; single tokens such as
  // error codes and field names are part of the public task contract.
  const push = (t) => { const v = t.trim(); const stmt = /^(assert\b|self\.assert\w+\(|expect\()/.test(v); if ((stmt && v.length >= 12) || (v.length >= 20 && /\s/.test(v))) frags.add(v); };
  const lines = testText.split(/\r?\n/);
  for (const line of lines) {
    // Whole assertion statements copied into the instruction.
    const st = line.trim();
    if (/^(assert\b|self\.assert\w+\(|expect\()/.test(st)) push(st);
    // Expected-output literals compared with == or ===.
    if (!/(assert|expect|==)/.test(line)) continue;
    for (const m of line.matchAll(/[=!]==?\s*(["'])((?:\\.|(?!\1).)*)\1|(["'])((?:\\.|(?!\3).)*)\3\s*[=!]==?/g)) push(m[2] ?? m[4] ?? "");
  }
  // Multi-line expected outputs (triple quoted blocks used in comparisons).
  for (const m of testText.matchAll(/(?:==|expect\w*)\s*(?:"""|''')([\s\S]{12,}?)(?:"""|''')/g)) push(m[1]);
  return [...frags];
}

const SECRET_PATTERNS = [
  [/\b(flag|answer|secret|password|passphrase|token|api[_-]?key)\s*[:=]\s*["'\`]?([^\s"'\`]{6,})/gi, "credential assignment"],
  [/\b[A-Fa-f0-9]{40,}\b/g, "long hex digest"],
  [/\b(sk_live_|sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})/g, "API key shape"],
];

export async function verifyTask(taskDir, { strict = false } = {}) {
  const findings = [];
  const add = (id, status, message, detail) => findings.push(detail === undefined ? { id, status, message } : { id, status, message, detail });
  const root = path.resolve(taskDir);
  let st = null;
  try { st = await stat(root); } catch { /* missing */ }
  if (!st || !st.isDirectory()) {
    add("task.dir", "fail", "Task directory not found: " + taskDir);
    return finalize(taskDir, findings, strict, {});
  }

  // 1. Required files
  const required = ["task.toml", "instruction.md", "environment/Dockerfile", "solution/solve.sh", "tests/test.sh"];
  const contents = {};
  for (const rel of required) {
    contents[rel] = await readIfFile(path.join(root, rel));
    if (contents[rel] === null) add("file." + rel, "fail", "Required file missing: " + rel);
    else add("file." + rel, "pass", "Present: " + rel);
  }

  // 2. task.toml
  let toml = null;
  if (contents["task.toml"] !== null) {
    try { toml = parseToml(contents["task.toml"]); add("toml.parse", "pass", "task.toml parses as TOML"); }
    catch (e) { add("toml.parse", "fail", "task.toml parse error: " + e.message); }
  }
  const info = {};
  if (toml) {
    if (toml.schema_version === HARBOR_SCHEMA) add("toml.schema_version", "pass", 'schema_version = "1.4"');
    else add("toml.schema_version", "fail", 'schema_version must be "1.4"', { found: toml.schema_version ?? null });

    const md = isTable(toml.metadata) ? toml.metadata : null;
    if (!md) add("toml.metadata", "fail", "[metadata] table missing");
    else {
      const authors = toml.task && Array.isArray(toml.task.authors) ? toml.task.authors : null;
      if (typeof md.author_name === "string" && md.author_name.trim()) { info.author = md.author_name; add("toml.metadata.author_name", "pass", "metadata.author_name = " + md.author_name); }
      else if (authors && authors.length && authors.every((a) => isTable(a) && typeof a.name === "string" && a.name.trim())) {
        info.author = authors.map((a) => a.name).join(", ");
        add("toml.metadata.author_name", "pass", "Author declared via [task].authors: " + info.author);
      } else add("toml.metadata.author_name", "fail", "Author missing: set metadata.author_name or [task].authors = [{ name = ... }]");
      if (typeof md.difficulty === "string" && ["easy", "medium", "hard"].includes(md.difficulty)) { info.difficulty = md.difficulty; add("toml.metadata.difficulty", "pass", "metadata.difficulty = " + md.difficulty); }
      else if (typeof md.difficulty === "string" && md.difficulty.trim()) { info.difficulty = md.difficulty; add("toml.metadata.difficulty", "warn", "metadata.difficulty is non-standard: " + md.difficulty); }
      else add("toml.metadata.difficulty", "fail", "metadata.difficulty missing (easy, medium, or hard)");
      if (typeof md.category === "string" && md.category.trim()) { info.category = md.category; add("toml.metadata.category", "pass", "metadata.category = " + md.category); }
      else add("toml.metadata.category", "fail", "metadata.category missing");
      if (Array.isArray(md.tags) && md.tags.length && md.tags.every((t) => typeof t === "string")) { info.tags = md.tags; add("toml.metadata.tags", "pass", "metadata.tags has " + md.tags.length + " tag(s)"); }
      else if (Array.isArray(md.tags)) add("toml.metadata.tags", "warn", "metadata.tags is empty");
      else add("toml.metadata.tags", "fail", "metadata.tags missing or not an array of strings");
    }
    for (const [sec, key] of [["verifier", "timeout_sec"], ["agent", "timeout_sec"], ["environment", "cpus"], ["environment", "memory_mb"], ["environment", "storage_mb"]]) {
      const id = "toml." + sec + "." + key;
      const tbl = toml[sec];
      if (!isTable(tbl)) { add(id, "fail", "[" + sec + "] table missing"); continue; }
      if (isPosNum(tbl[key])) { info[sec + "." + key] = tbl[key]; add(id, "pass", sec + "." + key + " = " + tbl[key]); }
      else add(id, "fail", sec + "." + key + " missing or not a positive number", { found: tbl[key] ?? null });
    }
    if (toml.task && typeof toml.task.name === "string") info.name = toml.task.name;
  }

  // 3. instruction.md
  const instr = contents["instruction.md"];
  if (instr !== null) {
    if (instr.trim().length >= 20) add("instruction.nonempty", "pass", "instruction.md has content (" + instr.trim().length + " chars)");
    else add("instruction.nonempty", "fail", "instruction.md is empty or too short");
  }

  // 4. solution/solve.sh
  const solve = contents["solution/solve.sh"];
  if (solve !== null) {
    const body = solve.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#")).join("\n");
    if (body.trim()) add("solution.nonempty", "pass", "solution/solve.sh is non-empty");
    else add("solution.nonempty", "fail", "solution/solve.sh has no commands");
  }

  // 5. tests/test.sh reward plumbing and strict flags
  const testSh = contents["tests/test.sh"];
  const testFiles = await walk(path.join(root, "tests"));
  const testTexts = {};
  for (const rel of testFiles) {
    const t = await readIfFile(path.join(root, "tests", rel));
    if (t !== null && t.length < 2_000_000) testTexts[rel] = t;
  }
  if (testSh !== null) {
    const rewardRe = /\/logs\/verifier\/reward\.(txt|json)|\$\{?HARBOR_REWARD_PATH\b|\$\{?(VERIFIER_LOG_DIR|REWARD_PATH|REWARD_FILE|LOG_DIR)\b|reward\.(txt|json)/;
    if (rewardRe.test(testSh)) {
      const strong = /\/logs\/verifier\/reward\.|HARBOR_REWARD_PATH/.test(testSh) ||
        (/VERIFIER_LOG_DIR=["']?\$\{VERIFIER_LOG_DIR:-\/logs\/verifier\}/.test(testSh) && /\$\{?VERIFIER_LOG_DIR\}?\/reward\.(txt|json)/.test(testSh));
      add("tests.reward_path", strong ? "pass" : "warn", strong ? "tests/test.sh writes the reward under /logs/verifier or $HARBOR_REWARD_PATH" : "tests/test.sh references a reward file through an indirect variable; confirm it resolves to /logs/verifier/reward.txt");
    } else add("tests.reward_path", "fail", "tests/test.sh never writes /logs/verifier/reward.txt or $HARBOR_REWARD_PATH");

    const lines = testSh.split(/\r?\n/).map((l) => l.trim()).filter((l) => !l.startsWith("#"));
    let e = false, u = false, pf = false;
    for (const l of lines) {
      let m = /^set\s+((?:-[a-zA-Z]+\s*)+)(?:;|$|\s)/.exec(l + " ");
      if (m) {
        for (const f of m[1].match(/-[a-zA-Z]+/g) || []) { if (f.includes("e")) e = true; if (f.includes("u")) u = true; }
        // bash shorthand: set -o pipefail may be written as "set -euo pipefail"
        if (/o/.test(m[1]) && /^set\s+(?:-[a-zA-Z]+\s+)*pipefail(\s|;|$)/.test(l)) pf = true;
      }
      if (/^set\s+-[a-zA-Z]*o[a-zA-Z]*\s+pipefail/.test(l)) pf = true;
      if (/^set\s+.*-o\s+pipefail/.test(l)) pf = true;
      if (/^set\s+-o\s+errexit/.test(l)) e = true;
      if (/^set\s+-o\s+nounset/.test(l)) u = true;
    }
    if (e && u && pf) add("tests.strict_shell", "pass", "tests/test.sh enables set -euo pipefail");
    else add("tests.strict_shell", "fail", "tests/test.sh is missing strict shell flags: " + [!e && "-e", !u && "-u", !pf && "pipefail"].filter(Boolean).join(" "));

    // Trivial reward without assertions
    const allTests = Object.values(testTexts).join("\n");
    const assertionRe = /\b(pytest|python3?\s+-m\s+(pytest|unittest)|unittest|node\s+--test|npm\s+test|jest|vitest|go\s+test|cargo\s+test|mvn\s+test|gradle\s+test|bats|rspec|\bdiff\b|\bcmp\b|assert|\[\s|\[\[|test\s+-|sha256sum|md5sum|jq\b)/;
    const hasAssertions = assertionRe.test(allTests);
    const passWriteRe = /(echo|printf)\s+["']?(1(\.0)?|true)["']?(\\n)?\s*>+\s*"?[\w\/.:\-${}]*reward\.(txt|json)/;
    const unconditionalPass = testSh.split(/\r?\n/).some((l, i, arr) => {
      if (!passWriteRe.test(l)) return false;
      // Conditional if the line itself or an enclosing line has if/&&/case/then logic
      const before = arr.slice(0, i).join("\n");
      const opens = (before.match(/^\s*(if|elif|case)\b/gm) || []).length;
      const closes = (before.match(/^\s*(fi|esac)\b/gm) || []).length;
      return !/(&&|\|\||\bif\b|\bthen\b)/.test(l) && opens <= closes;
    });
    if (!hasAssertions) add("tests.assertions", "fail", "tests/ contains no assertions or test runner; the reward is not earned by checks");
    else if (unconditionalPass) add("tests.assertions", "fail", "tests/test.sh writes a passing reward unconditionally, before or regardless of assertions");
    else add("tests.assertions", "pass", "tests/ runs assertions and the reward depends on their outcome");
    const trivial = Object.entries(testTexts).filter(([, t]) => /(echo|printf)\s+["']?1(\.0)?["']?\s*>+\s*"?\S*reward\.txt/.test(t) && !assertionRe.test(t));
    if (trivial.length) add("tests.trivial_reward", "fail", "Trivial reward write without assertions in: " + trivial.map(([f]) => "tests/" + f).join(", "));
  }
  if (contents["tests/test.sh"] !== null) {
    const others = testFiles.filter((f) => f !== "test.sh");
    if (others.length) add("tests.files", "pass", "tests/ has " + others.length + " test file(s): " + others.slice(0, 8).join(", "));
    else add("tests.files", "warn", "tests/ has only test.sh; inline checks must carry the assertions");
  }

  // 6. Dockerfile must not copy solution/ or tests/
  const df = contents["environment/Dockerfile"];
  if (df !== null) {
    const bad = [];
    for (const ins of dockerInstructions(df)) {
      if (ins.op !== "COPY" && ins.op !== "ADD") continue;
      for (const src of copySources(ins.args)) {
        const s = src.replace(/^\.\//, "");
        if (HIDDEN_DIRS.test(s) || /(^|\/)\.\.(\/|$)/.test(s)) bad.push(ins.op + " " + src);
        else if (s === "." || s === "*" || s === "./") {
          // Context-wide copy: check if solution/ or tests/ exist in the build context (environment/)
          const ctx = await walk(path.join(root, "environment"));
          const leaked = ctx.filter((f) => /^(solution|tests)\//.test(f));
          if (leaked.length) bad.push(ins.op + " " + src + " (context contains " + leaked.slice(0, 3).join(", ") + ")");
        }
      }
    }
    if (bad.length) add("docker.no_peek", "fail", "environment/Dockerfile copies hidden solution or tests into the agent image: " + bad.join("; "));
    else add("docker.no_peek", "pass", "environment/Dockerfile keeps solution/ and tests/ out of the agent image");
    if (!/^\s*FROM\s+\S+/im.test(df)) add("docker.from", "warn", "environment/Dockerfile has no FROM instruction");
  }

  // 7. instruction.md leakage of solution secrets or exact test assertions
  if (instr !== null) {
    const leaks = [];
    for (const [re, label] of SECRET_PATTERNS) {
      for (const m of instr.matchAll(re)) leaks.push(label + ": " + m[0].slice(0, 60));
    }
    if (/\bsolution\/solve\.sh\b|\bsolve\.sh\b/.test(instr)) leaks.push("instruction references solution/solve.sh");
    // Secret-looking literals from the solution that appear verbatim in the instruction
    if (solve) {
      // Literals that already appear in the task's starting files are public task data, not secrets.
      const envFiles = await walk(path.join(root, "environment"));
      let envText = "";
      for (const rel of envFiles) { const t = await readIfFile(path.join(root, "environment", rel)); if (t !== null && t.length < 2_000_000) envText += t + "\n"; }
      const solLiterals = new Set();
      for (const m of solve.matchAll(/["']([A-Za-z0-9_\-!@#$%^&*+=]{12,})["']/g)) {
        if (/\d/.test(m[1]) && /[A-Za-z]/.test(m[1]) && !envText.includes(m[1])) solLiterals.add(m[1]);
      }
      for (const lit of solLiterals) if (instr.includes(lit)) leaks.push("solution literal appears in instruction: " + lit.slice(0, 40));
    }
    const assertionLeaks = [];
    const testsJoined = Object.entries(testTexts).filter(([f]) => f !== "test.sh").map(([, t]) => t).join("\n");
    let envCorpus = null;
    for (const frag of extractAssertions(testsJoined)) {
      if (!instr.includes(frag)) continue;
      if (envCorpus === null) {
        envCorpus = "";
        for (const rel of await walk(path.join(root, "environment"))) { const t = await readIfFile(path.join(root, "environment", rel)); if (t !== null && t.length < 2_000_000) envCorpus += t + "\n"; }
      }
      if (envCorpus.includes(frag)) continue; // public fixture data named by the task itself
      assertionLeaks.push(frag.slice(0, 80));
    }
    if (leaks.length) add("instruction.no_secret_leak", "fail", "instruction.md leaks solution secrets: " + leaks.slice(0, 5).join("; "));
    else add("instruction.no_secret_leak", "pass", "instruction.md leaks no solution secrets");
    if (assertionLeaks.length) add("instruction.no_assertion_leak", "warn", "instruction.md repeats exact test assertion strings: " + assertionLeaks.slice(0, 5).map((s) => JSON.stringify(s)).join(", "));
    else add("instruction.no_assertion_leak", "pass", "instruction.md repeats no exact test assertion strings");
  }

  return finalize(taskDir, findings, strict, info);
}

function finalize(taskDir, findings, strict, info) {
  const counts = { pass: 0, warn: 0, fail: 0 };
  for (const f of findings) counts[f.status]++;
  const total = findings.length || 1;
  let score = Math.round((100 * (counts.pass + 0.5 * counts.warn)) / total);
  if (counts.fail) score = Math.min(score, 99 - Math.min(counts.fail * 5, 60));
  score = Math.max(0, Math.min(100, score));
  const failed = counts.fail > 0 || (strict && counts.warn > 0);
  return {
    tool: TOOL,
    version: VERSION,
    taskDir,
    harborSchema: HARBOR_SCHEMA,
    strict,
    task: info,
    score,
    counts,
    findings,
    verdict: failed ? "FAIL" : "PASS",
    exitCode: failed ? 1 : 0,
  };
}

export function formatReport(r) {
  const out = [];
  out.push(TOOL + " " + VERSION + ": " + r.verdict + "  score " + r.score + "/100  (pass " + r.counts.pass + ", warn " + r.counts.warn + ", fail " + r.counts.fail + ")" + (r.strict ? "  [strict]" : ""));
  out.push("task: " + r.taskDir + (r.task && r.task.name ? "  (" + r.task.name + ")" : ""));
  for (const f of r.findings) out.push("  " + f.status.toUpperCase().padEnd(4) + "  " + f.id.padEnd(32) + "  " + f.message);
  return out.join("\n") + "\n";
}
