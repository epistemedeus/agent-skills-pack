// stripe-webhook-audit core. Zero dependencies, Node 22 built-ins only.
import { createHmac, timingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";

export const VERSION = "1.0.0";
export const DEFAULT_TOLERANCE_SEC = 300;

export class UsageError extends Error {}

export const RULES = {
  "WH-RAW-001": {
    severity: "critical",
    title: "Raw body broken before signature verification",
    fix: "Mount express.raw({ type: 'application/json' }) on the webhook route before any express.json(), and pass the untouched raw body (Buffer or string) to constructEvent.",
  },
  "WH-SIG-001": {
    severity: "critical",
    title: "Missing Stripe signature verification",
    fix: "Read the stripe-signature header and verify it with stripe.webhooks.constructEvent(rawBody, sig, endpointSecret) before acting on the event.",
  },
  "WH-SIG-002": {
    severity: "critical",
    title: "Non constant-time signature comparison",
    fix: "Compare HMAC digests with crypto.timingSafeEqual (Node) or hmac.compare_digest (Python).",
  },
  "WH-IDEM-001": {
    severity: "critical",
    title: "Missing event.id deduplication",
    fix: "Record each processed event.id in a unique store and skip events already recorded; pass { idempotencyKey: event.id } on outbound Stripe writes.",
  },
  "WH-MATH-001": {
    severity: "critical",
    title: "Float arithmetic on minor-unit amounts",
    fix: "Keep Stripe amounts as integer minor units; use integer arithmetic or Math.round for any conversion.",
  },
  "WH-MATH-002": {
    severity: "high",
    title: "Hardcoded 100x conversion without zero-decimal currency guard",
    fix: "Derive the minor-unit factor from event currency (JPY, KRW, VND and other zero-decimal currencies use 1, not 100).",
  },
};

const SOURCE_EXT = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".tsx", ".jsx", ".py"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", ".next", "venv", ".venv", "__pycache__"]);

const STRIPE_EVENT_TYPES =
  /['"](checkout\.session\.(completed|async_payment_succeeded|async_payment_failed|expired)|invoice\.(paid|payment_succeeded|payment_failed|finalized)|payment_intent\.(succeeded|payment_failed|canceled|processing)|customer\.subscription\.(created|updated|deleted)|charge\.(succeeded|refunded|failed)|customer\.(created|updated)|payout\.(paid|failed))['"]/;

const AMOUNT = "(?:amount_total|amount_paid|amount_received|amount_due|amount_subtotal|amount_remaining|unit_amount|amount_captured|amount_refunded|amount)";

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

// Blank out comments while preserving offsets and line numbers.
function stripComments(src, isPy) {
  let out = "";
  let i = 0;
  const n = src.length;
  let quote = null;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (quote) {
      out += c;
      if (c === "\\") {
        out += d ?? "";
        i += 2;
        continue;
      }
      if (c === quote || (quote !== "\x60" && c === "\n")) quote = null;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || (!isPy && c === "\x60")) {
      quote = c;
      out += c;
      i++;
      continue;
    }
    if ((isPy && c === "#") || (!isPy && c === "/" && d === "/")) {
      while (i < n && src[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    if (!isPy && c === "/" && d === "*") {
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        out += src[i] === "\n" ? "\n" : " ";
        i++;
      }
      out += "  ";
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function collectFiles(target) {
  let st;
  try {
    st = statSync(target);
  } catch {
    throw new UsageError("path not found: " + target);
  }
  if (st.isFile()) return [resolve(target)];
  if (!st.isDirectory()) throw new UsageError("not a file or directory: " + target);
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(p);
      } else if (entry.isFile() && SOURCE_EXT.has(extname(entry.name).toLowerCase())) {
        files.push(resolve(p));
      }
    }
  };
  walk(target);
  return files;
}

function analyzeFile(path, root) {
  const raw = readFileSync(path, "utf8");
  const isPy = extname(path).toLowerCase() === ".py";
  const src = stripComments(raw, isPy);
  const rel = relative(root, path) || path;
  const findings = [];
  const add = (rule, index, message) =>
    findings.push({ rule, severity: RULES[rule].severity, file: rel, line: lineOf(src, Math.max(0, index)), message, fix: RULES[rule].fix });

  const hasEventTypes = STRIPE_EVENT_TYPES.test(src);
  const mentionsWebhook = /webhook/i.test(src) || /stripe-signature/i.test(src);
  const stripeContext = /stripe/i.test(src);
  const isHandler =
    stripeContext &&
    mentionsWebhook &&
    (hasEventTypes || /construct_?[eE]vent|stripe-signature/i.test(src) || /\bevent\.type\b|\bevent\[['"]type['"]\]/.test(src));
  if (!isHandler) return { isHandler: false, findings };

  // WH-RAW-001
  const restrung =
    /JSON\.stringify\s*\(\s*(req|request)\.body\s*\)|json\.dumps\s*\(\s*(req|request)\.(json|body|get_json\s*\(\s*\))\s*\)/.exec(src);
  if (restrung)
    add("WH-RAW-001", restrung.index, "Parsed body is re-serialized with JSON.stringify/json.dumps before signature verification; bytes differ from the signed payload.");
  const parsedBodyArg =
    /construct_?[eE]vent(?:Async)?\s*\(\s*(?:await\s+)?((?:req|request)\.json\s*\(\s*\)|(?:req|request)\.get_json\s*\(\s*\))/.exec(src);
  if (parsedBodyArg) add("WH-RAW-001", parsedBodyArg.index, "JSON-parsed body is passed to constructEvent; pass the raw request bytes instead.");
  const flaskParsed = /(?:construct_event|verify_header)\s*\(\s*(?:json\.dumps\s*\(\s*)?request\.(?:json\b|get_json)/.exec(src);
  if (flaskParsed) add("WH-RAW-001", flaskParsed.index, "Flask request.json is parsed; use request.get_data() or request.data for signature verification.");
  const routeJson =
    /\.(?:post|all)\s*\(\s*['"\x60][^'"\x60]*(?:webhook|stripe)[^'"\x60]*['"\x60]\s*,[^)]*\b(?:express|bodyParser|body_parser)\.json\s*\(/i.exec(src);
  if (routeJson) add("WH-RAW-001", routeJson.index, "Webhook route uses a JSON body parser; use express.raw({ type: 'application/json' }) on this route.");
  const routeRaw =
    /\.(?:post|all|use)\s*\(\s*['"\x60][^'"\x60]*(?:webhook|stripe)[^'"\x60]*['"\x60]\s*,[^)]*\b(?:express|bodyParser|body_parser)\.raw\s*\(/i.exec(src);
  const globalJson = /\b(?:app|server|router|api)\.use\s*\(\s*(?:express|bodyParser|body_parser)\.json\s*\(/g;
  for (const m of src.matchAll(globalJson)) {
    if (routeRaw && routeRaw.index < m.index) continue;
    add("WH-RAW-001", m.index, "Global JSON body parser runs before the webhook route, so the raw signed bytes are lost.");
    break;
  }

  // WH-SIG-001
  const verifies =
    /construct_?[eE]vent(?:Async)?\s*\(/.test(src) || /createHmac\s*\(|\bhmac\.new\s*\(|\bcrypto\.subtle\.sign\b|verifyHeader\s*\(/.test(src);
  const readsHeader = /stripe-signature/i.test(src) || /construct_?[eE]vent/.test(src);
  if (hasEventTypes && !(verifies && readsHeader)) {
    const m = STRIPE_EVENT_TYPES.exec(src);
    add(
      "WH-SIG-001",
      m ? m.index : 0,
      verifies
        ? "Handler computes or constructs events but never reads the stripe-signature header."
        : "Handler references Stripe event types without constructEvent or HMAC signature verification.",
    );
  }

  // WH-SIG-002
  const SIGWORD = "(?:signature|sig|digest|expected|computed|hmac|v1)";
  const cmpRes = isPy
    ? [new RegExp("\\b\\w*" + SIGWORD + "\\w*\\s*(?:==|!=)\\s*[^=]", "gi"), new RegExp("[^=!<>](?:==|!=)\\s*\\w*" + SIGWORD + "\\w*", "gi")]
    : [
        new RegExp("\\b\\w*" + SIGWORD + "\\w*\\s*(?:===|!==|==|!=)\\s*[^=]", "gi"),
        new RegExp("[^=!<>](?:===|!==|==|!=)\\s*\\w*" + SIGWORD + "\\w*", "gi"),
      ];
  const manualHmac = /createHmac\s*\(|\bhmac\.new\s*\(|\.digest\s*\(|hexdigest\s*\(/.test(src);
  if (manualHmac) {
    const seen = new Set();
    const srcLines = src.split("\n");
    for (const re of cmpRes) {
      for (const m of src.matchAll(re)) {
        const line = lineOf(src, m.index);
        const lineText = srcLines[line - 1] ?? "";
        if (/\.length\b|\blen\s*\(|timingSafeEqual|compare_digest|timestamp|tolerance|\btypeof\b|=\s*['"]|['"]\s*[=!]=/.test(lineText)) continue;
        if (!/sig|digest|expected|computed|hmac|v1/i.test(lineText)) continue;
        if (seen.has(line)) continue;
        seen.add(line);
        add("WH-SIG-002", m.index, "HMAC signature compared with a plain equality operator, which leaks timing; use a constant-time compare.");
      }
    }
  }

  // WH-IDEM-001
  const usesEventId = /\bevent\.id\b|\bevent\[['"]id['"]\]|\bevent\.get\(\s*['"]id['"]/.test(src);
  const tracks = /processed|seen|handled|dedup|idempot|already|duplicate|exists|on\s+conflict|insert\s+or\s+ignore|\bsadd\b|setnx|unique|\bdone\b/i.test(src);
  if (hasEventTypes && !(usesEventId && tracks)) {
    const m = STRIPE_EVENT_TYPES.exec(src);
    add(
      "WH-IDEM-001",
      m ? m.index : 0,
      usesEventId
        ? "event.id is referenced but never checked against a processed-event store before side effects."
        : "Handler acts on Stripe events without recording event.id, so Stripe retries can run side effects twice.",
    );
  }
  const outbound =
    /\bstripe\.[\w.]+\.(create|update|capture|cancel)\s*\(|\b(?:refunds|transfers|paymentIntents|payouts)\.(create|update)\s*\(/g;
  if (!/idempotency_?[kK]ey/.test(src)) {
    for (const m of src.matchAll(outbound)) {
      add("WH-IDEM-001", m.index, "Outbound Stripe write inside the webhook handler has no idempotencyKey.");
      break;
    }
  }

  // WH-MATH-001 and WH-MATH-002
  const amountOnLine = new RegExp("\\b" + AMOUNT + "\\b");
  const lines = src.split("\n");
  const zeroDecimalGuard =
    /zero[_-]?decimal|ZERO_DECIMAL|['"](?:jpy|krw|vnd|clp|bif|djf|gnf|kmf|mga|pyg|rwf|ugx|vuv|xaf|xof|xpf)['"]/i.test(src);
  let math001 = null;
  let math002 = null;
  const A = AMOUNT;
  lines.forEach((text, idx) => {
    if (!amountOnLine.test(text)) return;
    const rounded = /Math\.round|Math\.trunc|\bround\s*\(|\bint\s*\(|parseInt|Math\.floor|BigInt|toMinor|fromMinor/.test(text);
    const floatLiteral = new RegExp("\\b" + A + "\\b\\s*[*/]\\s*\\d*\\.\\d+|\\d*\\.\\d+\\s*[*/]\\s*[\\w.]*\\b" + A + "\\b").test(text);
    const parseFloatAmt = new RegExp("(?:parseFloat|\\bfloat)\\s*\\([^)]*\\b" + A + "\\b").test(text);
    const toFixed = new RegExp("\\b" + A + "\\b[^;]*\\.toFixed\\s*\\(").test(text);
    const div100 = new RegExp("\\b" + A + "\\b\\s*\\/\\s*100(?:\\.0+)?\\b|\\b100(?:\\.0+)?\\s*\\*\\s*[\\w.]*\\b" + A + "\\b").test(text);
    const mul100 = new RegExp("\\b" + A + "\\b\\s*\\*\\s*100(?:\\.0+)?\\b|\\b100(?:\\.0+)?\\s*\\/\\s*[\\w.]*\\b" + A + "\\b").test(text);
    if (math001 === null) {
      if (floatLiteral || parseFloatAmt || toFixed) math001 = { idx, why: "floating-point conversion" };
      else if ((div100 || mul100) && !rounded) math001 = { idx, why: "multiplication or division by 100 without integer rounding" };
    }
    if (math002 === null && (div100 || mul100) && !zeroDecimalGuard) math002 = { idx };
  });
  // Conversion through a variable derived from an amount, e.g. const dollars = total / 100.
  if ((math002 === null || math001 === null) && amountOnLine.test(src)) {
    const derived = /\b\w*(?:amount|total|cents|dollars|price|paid)\w*\s*(\/|\*)\s*100(?:\.0+)?\b|\b100(?:\.0+)?\s*(\*|\/)\s*\w*(?:amount|total|cents|dollars|price|paid)\w*/i;
    lines.forEach((text, idx) => {
      if (!derived.test(text)) return;
      if (math002 === null && !zeroDecimalGuard) math002 = { idx };
      const rounded = /Math\.round|Math\.trunc|\bround\s*\(|\bint\s*\(|parseInt|Math\.floor/.test(text);
      if (math001 === null && !rounded) math001 = { idx, why: "multiplication or division by 100 without integer rounding" };
    });
  }
  const offsetOfLine = (idx) => lines.slice(0, idx).reduce((a, l) => a + l.length + 1, 0);
  if (math001) add("WH-MATH-001", offsetOfLine(math001.idx), "Stripe amount field used in " + math001.why + "; amounts are integer minor units.");
  if (math002)
    add("WH-MATH-002", offsetOfLine(math002.idx), "Hardcoded factor of 100 converts Stripe amounts without checking for zero-decimal currencies such as JPY or KRW.");

  return { isHandler: true, findings };
}

export function scan(target) {
  const abs = resolve(target);
  const files = collectFiles(abs);
  const root = statSync(abs).isFile() ? resolve(abs, "..") : abs;
  const findings = [];
  let handlers = 0;
  for (const f of files) {
    const r = analyzeFile(f, root);
    if (r.isHandler) handlers++;
    findings.push(...r.findings);
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  const bySeverity = { critical: 0, high: 0 };
  for (const f of findings) bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
  return {
    tool: "stripe-webhook-audit",
    version: VERSION,
    command: "scan",
    target,
    filesScanned: files.length,
    handlersFound: handlers,
    ok: findings.length === 0,
    summary: { findings: findings.length, ...bySeverity, rules: [...new Set(findings.map((f) => f.rule))].sort() },
    findings,
  };
}

export function parseSignatureHeader(header) {
  const out = { t: null, v1: [] };
  for (const part of String(header).split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === "t" && /^\d+$/.test(v)) out.t = Number(v);
    else if (k === "v1" && /^[0-9a-fA-F]+$/.test(v)) out.v1.push(v.toLowerCase());
  }
  return out;
}

export function signPayload(payload, secret, timestamp) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const mac = createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(timestamp + ".", "utf8"), body]))
    .digest("hex");
  return "t=" + timestamp + ",v1=" + mac;
}

export function verifySignature({ payload, header, secret, tolerance = DEFAULT_TOLERANCE_SEC, now = Math.floor(Date.now() / 1000) }) {
  if (!Buffer.isBuffer(payload)) payload = Buffer.from(String(payload), "utf8");
  const parsed = parseSignatureHeader(header);
  const result = {
    tool: "stripe-webhook-audit",
    version: VERSION,
    command: "verify-sig",
    valid: false,
    reason: "",
    timestamp: parsed.t,
    now,
    toleranceSeconds: tolerance,
    ageSeconds: parsed.t === null ? null : now - parsed.t,
    signaturesChecked: parsed.v1.length,
    scheme: "v1 HMAC-SHA256",
  };
  if (parsed.t === null) return { ...result, reason: "missing or invalid timestamp (t=) in stripe-signature header" };
  if (parsed.v1.length === 0) return { ...result, reason: "no v1 signature found in stripe-signature header" };
  const expected = createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(parsed.t + ".", "utf8"), payload]))
    .digest();
  let matched = false;
  for (const candidate of parsed.v1) {
    const got = Buffer.from(candidate, "hex");
    if (got.length === expected.length && timingSafeEqual(got, expected)) matched = true;
  }
  if (!matched) return { ...result, reason: "signature mismatch: payload, secret, or header does not match" };
  if (tolerance > 0 && Math.abs(now - parsed.t) > tolerance)
    return { ...result, reason: "timestamp outside tolerance: age " + (now - parsed.t) + "s exceeds " + tolerance + "s" };
  return { ...result, valid: true, reason: "signature valid" };
}

export function formatScanText(r) {
  const lines = ["stripe-webhook-audit scan " + r.target, "files scanned: " + r.filesScanned + ", webhook handlers: " + r.handlersFound];
  if (r.ok) lines.push("PASS: no findings");
  else {
    lines.push("FAIL: " + r.summary.findings + " finding(s) [" + r.summary.rules.join(", ") + "]");
    for (const f of r.findings) {
      lines.push("  " + f.file + ":" + f.line + " " + f.rule + " (" + f.severity + ") " + f.message);
      lines.push("    fix: " + f.fix);
    }
  }
  return lines.join("\n") + "\n";
}

export function formatVerifyText(r) {
  return (
    [
      "stripe-webhook-audit verify-sig: " + (r.valid ? "VALID" : "INVALID"),
      "reason: " + r.reason,
      "timestamp: " + (r.timestamp ?? "none") + ", now: " + r.now + ", age: " + (r.ageSeconds ?? "n/a") + "s, tolerance: " + r.toleranceSeconds + "s",
    ].join("\n") + "\n"
  );
}
