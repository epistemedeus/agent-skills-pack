// http200-semantic-guard core library. Zero dependencies, Node 22 built-ins only.

export const VERSION = "1.0.0";

export const IDS = Object.freeze({
  SOFT_ERROR: "SEM-200-ERR",
  ENTITY: "SEM-ENTITY",
  UNIT: "SEM-UNIT",
  RENAME: "SEM-RENAME",
  MISSING: "SEM-MISSING",
  TYPE: "SEM-TYPE",
});

const DEFAULT_RATIO_THRESHOLD = 10;

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

export function parsePath(path) {
  if (path === "" || path === "$") return [];
  return String(path)
    .replace(/^\$\.?/, "")
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .filter((s) => s.length > 0);
}

export function getPath(obj, path) {
  const parts = Array.isArray(path) ? path : parsePath(path);
  let cur = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined) return { found: false, value: undefined };
    if (Array.isArray(cur)) {
      const i = Number(p);
      if (!Number.isInteger(i) || i < 0 || i >= cur.length) return { found: false, value: undefined };
      cur = cur[i];
    } else if (typeof cur === "object") {
      if (!Object.prototype.hasOwnProperty.call(cur, p)) return { found: false, value: undefined };
      cur = cur[p];
    } else {
      return { found: false, value: undefined };
    }
  }
  return { found: true, value: cur };
}

export function typeOf(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function typeMatches(expected, actual) {
  if (expected === "number") return actual === "number" || actual === "integer";
  return expected === actual;
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function joinPath(parent, key) {
  return parent ? parent + "." + key : String(key);
}

function finding(id, category, severity, path, expected, actual, message, extra = {}) {
  return { id, category, severity, path, expected, actual, message, ...extra };
}

// ---------------------------------------------------------------------------
// Similarity (normalized tokens + Levenshtein)
// ---------------------------------------------------------------------------

export function tokenize(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-zA-Z])(\d)/g, "$1 $2")
    .replace(/(\d)([a-zA-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((t) => t.toLowerCase());
}

export function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[b.length];
}

export function similarity(a, b) {
  const ta = tokenize(a);
  const tb = tokenize(b);
  const ja = ta.join("");
  const jb = tb.join("");
  if (!ja.length && !jb.length) return 1;
  if (ja === jb) return 1;
  const lev = 1 - levenshtein(ja, jb) / Math.max(ja.length, jb.length, 1);
  const sa = new Set(ta);
  const sb = new Set(tb);
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  const union = sa.size + sb.size - inter;
  const jac = union ? inter / union : 0;
  // A shared token (e.g. the "id" in user_id vs account_id, or "amount" in
  // total_amount vs amount_cents) signals the same role, so it lifts the score.
  const shared = inter > 0 ? 0.3 : 0;
  return Math.min(1, Math.max(lev, 0.6 * lev + 0.4 * jac) + shared);
}

const RENAME_THRESHOLD = 0.45;

// ---------------------------------------------------------------------------
// Response normalization
// ---------------------------------------------------------------------------

// Accepts a raw payload, or a captured envelope { status|statusCode|http_status, headers, body }.
export function normalizeResponse(input, meta = {}) {
  let status = meta.status ?? null;
  let headers = meta.headers ?? {};
  let body = input;
  let contentType = meta.contentType ?? null;

  if (isPlainObject(input)) {
    const statusKey = ["statusCode", "http_status", "httpStatus"].find((k) => Number.isInteger(input[k]))
      ?? (Number.isInteger(input.status) && Object.prototype.hasOwnProperty.call(input, "body") ? "status" : null);
    if (statusKey && Object.prototype.hasOwnProperty.call(input, "body")) {
      status = input[statusKey];
      body = input.body;
      if (isPlainObject(input.headers)) headers = input.headers;
    }
  }
  if (!contentType) {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === "content-type") contentType = String(v);
    }
  }
  if (typeof body === "string") {
    const trimmed = body.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        body = JSON.parse(trimmed);
      } catch {
        // keep as text
      }
    }
  }
  return { status, headers, contentType, body };
}

// ---------------------------------------------------------------------------
// Detectors
// ---------------------------------------------------------------------------

const HTML_RE = /^\s*(<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>])/i;
const HTML_SOFT_ERROR_RE = /(sign[\s-]?in|log[\s-]?in|session (has )?expired|access denied|unauthori[sz]ed|forbidden|not found|internal server error|something went wrong|an error (has )?occurred|service unavailable|bad gateway|captcha|verify you are (a )?human)/i;
const STATUS_ERROR_VALUES = new Set(["error", "failed", "failure", "fail", "ko"]);

function nonEmpty(v) {
  if (v === null || v === undefined || v === false) return false;
  if (typeof v === "string") return v.trim().length > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (isPlainObject(v)) return Object.keys(v).length > 0;
  if (typeof v === "number") return true;
  return Boolean(v);
}

export function detectSoftError(resp, contract = {}) {
  const out = [];
  const { status, body, contentType } = resp;
  const in200 = status === null || status === 200;

  if (status !== null && status !== 200) {
    out.push(finding(IDS.SOFT_ERROR, "soft_error", "warning", "$", 200, status,
      "HTTP status " + status + " is not 200; the failure is visible at the transport layer."));
  }

  if (typeof body === "string") {
    const isHtml = HTML_RE.test(body) || (contentType && /text\/html/i.test(contentType));
    if (isHtml) {
      const m = body.match(HTML_SOFT_ERROR_RE);
      const title = (body.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1];
      out.push(finding(IDS.SOFT_ERROR, "soft_error", "error", "$", "JSON payload",
        "HTML document" + (title ? ' titled "' + title.trim() + '"' : ""),
        "HTML " + (m ? '"' + m[1].toLowerCase() + '" page' : "page") + " returned" + (in200 ? " with HTTP 200" : "") + " instead of the expected payload."));
    } else if (body.trim() === "") {
      out.push(finding(IDS.SOFT_ERROR, "soft_error", "error", "$", "JSON payload", "empty body",
        "Empty response body returned" + (in200 ? " with HTTP 200" : "") + "."));
    } else if ((contentType && /json/i.test(contentType)) || /^[\s]*[\[{]/.test(body)) {
      out.push(finding(IDS.SOFT_ERROR, "soft_error", "error", "$", "valid JSON", body.trim().slice(0, 80),
        "Response body is not valid JSON."));
    }
    return out;
  }

  if (!isPlainObject(body)) return out;

  const expectedFields = collectExpectedFields(contract);
  const payloadPresent = expectedFields.length > 0 && expectedFields.some((p) => getPath(body, p).found);

  const scopes = [{ obj: body, prefix: "" }];
  for (const k of ["data", "result", "response"]) {
    if (isPlainObject(body[k])) scopes.push({ obj: body[k], prefix: k });
  }

  for (const { obj, prefix } of scopes) {
    const p = (k) => joinPath(prefix, k);
    if (obj.ok === false) {
      out.push(finding(IDS.SOFT_ERROR, "soft_error", "error", p("ok"), true, false,
        "Envelope field ok is false under HTTP " + (status ?? 200) + "."));
    }
    if (obj.success === false) {
      out.push(finding(IDS.SOFT_ERROR, "soft_error", "error", p("success"), true, false,
        "Envelope field success is false under HTTP " + (status ?? 200) + "."));
    }
    if (typeof obj.status === "string" && STATUS_ERROR_VALUES.has(obj.status.trim().toLowerCase())) {
      out.push(finding(IDS.SOFT_ERROR, "soft_error", "error", p("status"), "ok", obj.status,
        'Envelope status is "' + obj.status + '" under HTTP ' + (status ?? 200) + "."));
    }
    for (const k of ["error", "errors"]) {
      if (Object.prototype.hasOwnProperty.call(obj, k) && nonEmpty(obj[k])) {
        if (expectedFields.length > 0 && payloadPresent) continue;
        out.push(finding(IDS.SOFT_ERROR, "soft_error", "error", p(k), "absent or empty", obj[k],
          "Non-empty " + k + " field returned under HTTP " + (status ?? 200)
          + (expectedFields.length > 0 ? " and expected payload fields are absent." : ".")));
      }
    }
  }
  return dedupe(out);
}

function collectExpectedFields(contract = {}) {
  const fields = [];
  for (const f of contract.requiredFields ?? []) fields.push(typeof f === "string" ? f : f.path);
  for (const e of contract.entity ?? []) if (e && e.path) fields.push(e.path);
  return fields.filter(Boolean);
}

function dedupe(list) {
  const seen = new Set();
  return list.filter((f) => {
    const k = f.id + "|" + f.path + "|" + f.message;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function looseEqual(expected, actual) {
  if (expected === actual) return true;
  if (actual === null || actual === undefined) return false;
  if (typeof expected === "string" && (typeof actual === "number" || typeof actual === "boolean")) {
    return expected === String(actual);
  }
  if (typeof actual === "string" && (typeof expected === "number" || typeof expected === "boolean")) {
    return actual === String(expected);
  }
  if (typeof expected === "object" && typeof actual === "object") {
    return JSON.stringify(expected) === JSON.stringify(actual);
  }
  return false;
}

export function parseExpect(expr) {
  const i = String(expr).indexOf("=");
  if (i <= 0) throw new Error("Invalid --expect value " + JSON.stringify(expr) + ". Use path=value.");
  const path = expr.slice(0, i).trim();
  const raw = expr.slice(i + 1);
  let value = raw;
  if (/^-?\d+(\.\d+)?$/.test(raw)) value = Number(raw);
  else if (raw === "true") value = true;
  else if (raw === "false") value = false;
  else if (raw === "null") value = null;
  return { path, equals: value, source: "--expect" };
}

export function detectEntity(body, rules) {
  const out = [];
  if (!isPlainObject(body) && !Array.isArray(body)) {
    if (rules.length) {
      for (const r of rules) {
        out.push(finding(IDS.ENTITY, "wrong_entity", "error", r.path, describeRule(r), undefined,
          "Entity path " + r.path + " is absent because the body is not a JSON object or array."));
      }
    }
    return out;
  }
  for (const r of rules) {
    const { found, value } = getPath(body, r.path);
    const actual = found ? value : undefined;
    let ok = found;
    if (ok && Object.prototype.hasOwnProperty.call(r, "equals")) ok = looseEqual(r.equals, value);
    if (ok && Array.isArray(r.oneOf)) ok = r.oneOf.some((v) => looseEqual(v, value));
    if (ok && typeof r.regex === "string") ok = typeof value === "string" ? new RegExp(r.regex).test(value) : new RegExp(r.regex).test(String(value));
    if (!ok) {
      out.push(finding(IDS.ENTITY, "wrong_entity", "error", r.path, describeRule(r), found ? actual : "(absent)",
        found
          ? "Wrong entity at " + r.path + ": expected " + JSON.stringify(describeRule(r)) + ", got " + JSON.stringify(actual) + "."
          : "Entity path " + r.path + " is absent; expected " + JSON.stringify(describeRule(r)) + ".",
        r.source ? { source: r.source } : {}));
    }
  }
  return out;
}

function describeRule(r) {
  if (Object.prototype.hasOwnProperty.call(r, "equals")) return r.equals;
  if (Array.isArray(r.oneOf)) return { oneOf: r.oneOf };
  if (typeof r.regex === "string") return { regex: r.regex };
  return "(present)";
}

// Currency codes are compared exactly (case-insensitive only). USD, USDC, XNO, and sats
// are four distinct units and are never treated as interchangeable.
export function sameCurrency(a, b) {
  return String(a).trim().toUpperCase() === String(b).trim().toUpperCase();
}

const CURRENCY_KEYS = ["currency", "currency_code", "currencyCode", "ccy", "asset", "denomination", "unit"];
const KNOWN_CODES = new Set(["USD", "USDC", "USDT", "EUR", "GBP", "JPY", "CAD", "AUD", "CHF", "CNY", "XNO", "SATS", "BTC", "ETH", "SOL"]);

function looksLikeCurrency(v) {
  return typeof v === "string" && /^[A-Za-z]{3,6}$/.test(v.trim()) && KNOWN_CODES.has(v.trim().toUpperCase());
}

function siblingCurrency(obj, parentPath) {
  if (!isPlainObject(obj)) return null;
  for (const k of CURRENCY_KEYS) {
    if (typeof obj[k] === "string" && (k !== "unit" || looksLikeCurrency(obj[k]))) {
      return { path: joinPath(parentPath, k), value: obj[k] };
    }
  }
  return null;
}

function parentOf(path) {
  const parts = parsePath(path);
  return parts.slice(0, -1).join(".");
}

function classicScale(ratio) {
  const r = ratio >= 1 ? ratio : 1 / ratio;
  const near = (x) => Math.abs(r - x) / x <= 0.01;
  if (near(100)) return "100x scale shift, the classic cents versus dollars (minor versus major unit) drift";
  if (near(1000)) return "1000x scale shift, the classic seconds versus milliseconds or KB versus bytes drift";
  if (near(1000000)) return "1000000x scale shift, the classic thousands versus millions or micros drift";
  return null;
}

function fmtRatio(ratio) {
  if (!Number.isFinite(ratio)) return "infinite";
  return (ratio >= 1 ? ratio : ratio).toPrecision(4).replace(/\.?0+$/, "") + "x";
}

export function detectUnitDrift(body, contract = {}, baseline = null, renameMap = new Map()) {
  const out = [];
  const rules = contract.numeric ?? [];

  for (const rule of rules) {
    const { found, value } = getPath(body, rule.path);
    if (!found) continue; // missing handled by schema detector
    if (typeof value !== "number" || !Number.isFinite(value)) {
      out.push(finding(IDS.UNIT, "unit_drift", "error", rule.path, "finite number", value,
        "Numeric field " + rule.path + " is " + typeOf(value) + ", not a finite number."));
      continue;
    }
    const unitLabel = rule.unit ? " " + rule.unit : "";
    if (typeof rule.min === "number" && value < rule.min) {
      out.push(finding(IDS.UNIT, "unit_drift", "error", rule.path, ">= " + rule.min + unitLabel, value,
        "Value at " + rule.path + " is " + value + unitLabel + ", below the minimum " + rule.min + unitLabel + "."));
    }
    if (typeof rule.max === "number" && value > rule.max) {
      const ratio = rule.max !== 0 ? value / rule.max : Infinity;
      const hint = ratio >= DEFAULT_RATIO_THRESHOLD ? classicScale(value / (rule.max)) : null;
      out.push(finding(IDS.UNIT, "unit_drift", "error", rule.path, "<= " + rule.max + unitLabel, value,
        "Value at " + rule.path + " is " + value + unitLabel + ", above the maximum " + rule.max + unitLabel + "."
        + (hint ? " Possible " + hint + "." : "")));
    }
    if (rule.expectedCurrency) {
      const cPath = rule.currencyPath ?? defaultCurrencyPath(body, rule.path);
      const c = cPath ? getPath(body, cPath) : { found: false };
      if (!c.found) {
        out.push(finding(IDS.UNIT, "unit_drift", "warning", cPath ?? rule.path, rule.expectedCurrency, "(absent)",
          "Expected currency " + rule.expectedCurrency + " for " + rule.path + " but no currency field was found."));
      } else if (!sameCurrency(c.value, rule.expectedCurrency)) {
        out.push(finding(IDS.UNIT, "unit_drift", "error", cPath, rule.expectedCurrency, c.value,
          "Currency at " + cPath + " is " + JSON.stringify(c.value) + ", expected " + JSON.stringify(rule.expectedCurrency) + ". Currency codes are distinct units."));
      }
    }
  }

  if (baseline !== null && baseline !== undefined && (isPlainObject(baseline) || Array.isArray(baseline))) {
    const thresholdFor = (path) => {
      const rule = rules.find((r) => r.path === path);
      return rule && typeof rule.maxRatioToBaseline === "number" ? rule.maxRatioToBaseline : DEFAULT_RATIO_THRESHOLD;
    };
    const pairs = [];
    walkNumbers(baseline, "", (path, baseVal, parentObj, parentPath) => {
      let cur = getPath(body, path);
      let curPath = path;
      if (!cur.found && renameMap.has(path)) {
        curPath = renameMap.get(path);
        cur = getPath(body, curPath);
      }
      if (cur.found && typeof cur.value === "number" && Number.isFinite(cur.value)) {
        pairs.push({ path, curPath, baseVal, curVal: cur.value, parentObj, parentPath });
      }
    });
    for (const { path, curPath, baseVal, curVal } of pairs) {
      const threshold = thresholdFor(path);
      let ratio;
      if (baseVal === 0) ratio = curVal === 0 ? 1 : Infinity;
      else ratio = curVal / baseVal;
      const signFlip = baseVal !== 0 && curVal !== 0 && Math.sign(baseVal) !== Math.sign(curVal);
      const mag = Math.abs(ratio);
      if (mag >= threshold || mag <= 1 / threshold || (baseVal === 0 && curVal !== 0)) {
        const hint = Number.isFinite(ratio) ? classicScale(ratio) : null;
        out.push(finding(IDS.UNIT, "unit_drift", "error", curPath, baseVal, curVal,
          "Magnitude jump at " + curPath + ": baseline " + baseVal + ", now " + curVal + " (" + fmtRatio(ratio) + ")."
          + (hint ? " This is a " + hint + "." : "")
          + (curPath !== path ? " Compared against renamed baseline field " + path + "." : ""),
          { ratio: Number.isFinite(ratio) ? Number(ratio.toPrecision(6)) : null, baselinePath: path }));
      } else if (signFlip) {
        out.push(finding(IDS.UNIT, "unit_drift", "error", curPath, baseVal, curVal,
          "Sign flip at " + curPath + ": baseline " + baseVal + ", now " + curVal + ".",
          { ratio: Number(ratio.toPrecision(6)), baselinePath: path }));
      }
    }

    // Currency flips anywhere in the tree.
    walkObjects(baseline, "", (obj, path) => {
      for (const k of CURRENCY_KEYS) {
        if (typeof obj[k] !== "string") continue;
        if (k === "unit" && !looksLikeCurrency(obj[k])) continue;
        const cPath = joinPath(path, k);
        let cur = getPath(body, cPath);
        let curPath = cPath;
        if (!cur.found && renameMap.has(cPath)) {
          curPath = renameMap.get(cPath);
          cur = getPath(body, curPath);
        }
        if (cur.found && typeof cur.value === "string" && !sameCurrency(cur.value, obj[k])) {
          out.push(finding(IDS.UNIT, "unit_drift", "error", curPath, obj[k], cur.value,
            "Currency flip at " + curPath + ": baseline " + JSON.stringify(obj[k]) + ", now " + JSON.stringify(cur.value) + ". Currency codes are distinct units."));
        }
      }
    });
  }

  // Contract-level currency expectation without a numeric rule.
  if (contract.expectedCurrency && !rules.some((r) => r.expectedCurrency)) {
    const cPath = contract.currencyPath ?? (siblingCurrency(body, "")?.path ?? "currency");
    const c = getPath(body, cPath);
    if (c.found && typeof c.value === "string" && !sameCurrency(c.value, contract.expectedCurrency)) {
      out.push(finding(IDS.UNIT, "unit_drift", "error", cPath, contract.expectedCurrency, c.value,
        "Currency at " + cPath + " is " + JSON.stringify(c.value) + ", expected " + JSON.stringify(contract.expectedCurrency) + ". Currency codes are distinct units."));
    }
  }
  return dedupe(out);
}

function defaultCurrencyPath(body, numericPath) {
  const parent = parentOf(numericPath);
  const pObj = parent ? getPath(body, parent) : { found: true, value: body };
  if (!pObj.found) return null;
  const sib = siblingCurrency(pObj.value, parent);
  return sib ? sib.path : null;
}

function walkNumbers(node, path, cb, parentObj = null, parentPath = "") {
  if (typeof node === "number" && Number.isFinite(node)) {
    cb(path, node, parentObj, parentPath);
  } else if (Array.isArray(node)) {
    node.forEach((v, i) => walkNumbers(v, joinPath(path, i), cb, node, path));
  } else if (isPlainObject(node)) {
    for (const [k, v] of Object.entries(node)) walkNumbers(v, joinPath(path, k), cb, node, path);
  }
}

function walkObjects(node, path, cb) {
  if (Array.isArray(node)) {
    node.forEach((v, i) => walkObjects(v, joinPath(path, i), cb));
  } else if (isPlainObject(node)) {
    cb(node, path);
    for (const [k, v] of Object.entries(node)) walkObjects(v, joinPath(path, k), cb);
  }
}

// Schema: required fields, renames, missing, type drift.
export function detectSchema(body, contract = {}, baseline = null) {
  const out = [];
  const renameMap = new Map(); // baseline/required path -> actual path
  const bodyIsStructured = isPlainObject(body) || Array.isArray(body);

  // Required fields from contract.
  const required = (contract.requiredFields ?? []).map((f) => (typeof f === "string" ? { path: f } : f));
  const missingRequired = [];
  for (const req of required) {
    const { found, value } = getPath(body, req.path);
    if (!found) {
      missingRequired.push(req);
      continue;
    }
    if (req.type && !typeMatches(req.type, typeOf(value))) {
      out.push(finding(IDS.TYPE, "schema_drift", "error", req.path, req.type, typeOf(value),
        "Type change at " + req.path + ": expected " + req.type + ", got " + typeOf(value) + "."));
    }
    if (value === null && req.nullable === false) {
      out.push(finding(IDS.TYPE, "schema_drift", "error", req.path, req.type ?? "non-null", "null",
        "Field " + req.path + " is null."));
    }
  }

  // Declared types map.
  if (isPlainObject(contract.types)) {
    for (const [path, t] of Object.entries(contract.types)) {
      const { found, value } = getPath(body, path);
      if (found && !typeMatches(t, typeOf(value))) {
        out.push(finding(IDS.TYPE, "schema_drift", "error", path, t, typeOf(value),
          "Type change at " + path + ": expected " + t + ", got " + typeOf(value) + "."));
      }
    }
  }

  // Baseline key comparison (recursive), builds rename map.
  const renamedFrom = new Set();
  if (baseline !== null && baseline !== undefined && bodyIsStructured) {
    compareLevel(baseline, body, "", out, renameMap, renamedFrom, contract);
  }

  // Required fields that vanished: look for a likely rename among new keys at the same level.
  for (const req of missingRequired) {
    const parts = parsePath(req.path);
    const key = parts[parts.length - 1];
    const parent = parts.slice(0, -1).join(".");
    if (renamedFrom.has(req.path)) continue; // already reported as rename via baseline
    let candidate = null;
    if (bodyIsStructured) {
      const parentActual = mapParent(parent, renameMap);
      const bParent = parentActual ? getPath(body, parentActual) : { found: true, value: body };
      if (bParent.found && isPlainObject(bParent.value)) {
        const known = knownKeysAt(parent, contract, baseline);
        const newKeys = Object.keys(bParent.value).filter((k) => !known.has(k));
        candidate = bestRename(key, newKeys, bParent.value);
        if (candidate) {
          const actualPath = joinPath(parentActual, candidate.key);
          renameMap.set(req.path, actualPath);
          out.push(finding(IDS.RENAME, "schema_drift", "error", req.path, req.path, actualPath,
            "Required field " + req.path + " is missing; likely renamed to " + actualPath + " (similarity " + candidate.score.toFixed(2) + ").",
            { renamedTo: actualPath, similarity: Number(candidate.score.toFixed(3)) }));
          continue;
        }
      }
    }
    out.push(finding(IDS.MISSING, "schema_drift", "error", req.path, "present", "(absent)",
      "Required field " + req.path + " is missing."));
  }

  return { findings: dedupe(out), renameMap };
}

function mapParent(parent, renameMap) {
  if (!parent) return "";
  if (renameMap.has(parent)) return renameMap.get(parent);
  return parent;
}

function knownKeysAt(parent, contract, baseline) {
  const known = new Set();
  if (baseline !== null && baseline !== undefined) {
    const b = parent ? getPath(baseline, parent) : { found: true, value: baseline };
    if (b.found && isPlainObject(b.value)) for (const k of Object.keys(b.value)) known.add(k);
  }
  for (const f of contract.requiredFields ?? []) {
    const parts = parsePath(typeof f === "string" ? f : f.path);
    if (parts.slice(0, -1).join(".") === parent) known.add(parts[parts.length - 1]);
  }
  for (const k of contract.knownFields ?? []) {
    const parts = parsePath(k);
    if (parts.slice(0, -1).join(".") === parent) known.add(parts[parts.length - 1]);
  }
  return known;
}

function bestRename(missingKey, candidates, container = null) {
  let best = null;
  const missingTokens = tokenize(missingKey);
  for (const key of candidates) {
    // A pre-existing nested object whose name is a token prefix of the missing
    // key (user vs user_id) is a parent record, not a rename.
    const ct = tokenize(key);
    if (container && isPlainObject(container[key]) && ct.length < missingTokens.length
      && ct.every((t, i) => missingTokens[i] === t)) continue;
    const score = similarity(missingKey, key);
    if (score >= RENAME_THRESHOLD && (!best || score > best.score)) best = { key, score };
  }
  return best;
}

function compareLevel(base, cur, path, out, renameMap, renamedFrom, contract) {
  if (Array.isArray(base)) {
    if (!Array.isArray(cur)) {
      if (cur !== undefined) {
        out.push(finding(IDS.TYPE, "schema_drift", "error", path || "$", "array", typeOf(cur),
          "Type change at " + (path || "$") + ": baseline array, got " + typeOf(cur) + "."));
      }
      return;
    }
    const n = Math.min(base.length, cur.length);
    for (let i = 0; i < n; i++) compareLevel(base[i], cur[i], joinPath(path, i), out, renameMap, renamedFrom, contract);
    return;
  }
  if (!isPlainObject(base)) {
    if (cur === undefined) return;
    const bt = typeOf(base);
    const ct = typeOf(cur);
    if (base === null || cur === null) {
      if (bt !== ct && cur !== null) return; // null baseline gives no type expectation
      if (bt !== ct) {
        out.push(finding(IDS.TYPE, "schema_drift", "error", path || "$", bt, ct,
          "Type change at " + (path || "$") + ": baseline " + bt + ", got " + ct + "."));
      }
      return;
    }
    if (!typeMatches(bt === "integer" ? "number" : bt, ct)) {
      out.push(finding(IDS.TYPE, "schema_drift", "error", path || "$", bt, ct,
        "Type change at " + (path || "$") + ": baseline " + bt + ", got " + ct + "."));
    }
    return;
  }
  if (!isPlainObject(cur)) {
    if (cur !== undefined) {
      out.push(finding(IDS.TYPE, "schema_drift", "error", path || "$", "object", typeOf(cur),
        "Type change at " + (path || "$") + ": baseline object, got " + typeOf(cur) + "."));
    }
    return;
  }

  const baseKeys = Object.keys(base);
  const curKeys = new Set(Object.keys(cur));
  const missing = baseKeys.filter((k) => !curKeys.has(k));
  const baseSet = new Set(baseKeys);
  const added = Object.keys(cur).filter((k) => !baseSet.has(k));

  // Greedy best-match pairing of missing keys to added keys.
  const pairs = [];
  for (const m of missing) {
    for (const a of added) {
      const s = similarity(m, a);
      if (s >= RENAME_THRESHOLD) pairs.push({ m, a, s });
    }
  }
  pairs.sort((x, y) => y.s - x.s || x.m.localeCompare(y.m) || x.a.localeCompare(y.a));
  const usedM = new Set();
  const usedA = new Set();
  for (const p of pairs) {
    if (usedM.has(p.m) || usedA.has(p.a)) continue;
    usedM.add(p.m);
    usedA.add(p.a);
    const from = joinPath(path, p.m);
    const to = joinPath(path, p.a);
    renameMap.set(from, to);
    renamedFrom.add(from);
    out.push(finding(IDS.RENAME, "schema_drift", "error", from, from, to,
      "Field " + from + " is missing and " + to + " appeared at the same level; likely renamed " + p.m + " to " + p.a + " (similarity " + p.s.toFixed(2) + ").",
      { renamedTo: to, similarity: Number(p.s.toFixed(3)) }));
    compareLevel(base[p.m], cur[p.a], to, out, renameMap, renamedFrom, contract);
    // Record nested rename paths relative to the renamed parent so lookups still work.
    for (const [bk, bv] of [...renameMap.entries()]) {
      if (bk.startsWith(to + ".")) renameMap.set(from + bk.slice(to.length), bv);
    }
  }
  for (const m of missing) {
    if (usedM.has(m)) continue;
    const mp = joinPath(path, m);
    out.push(finding(IDS.MISSING, "schema_drift", "error", mp, "present", "(absent)",
      "Field " + mp + " present in the baseline is missing from the response."));
  }
  for (const k of baseKeys) {
    if (!curKeys.has(k)) continue;
    compareLevel(base[k], cur[k], joinPath(path, k), out, renameMap, renamedFrom, contract);
  }
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export function analyze(input, options = {}) {
  const contract = options.contract ?? {};
  let baseline = options.baseline ?? null;
  if (baseline !== null) baseline = normalizeResponse(baseline).body;
  const resp = normalizeResponse(input, options.meta ?? {});
  const body = resp.body;

  const entityRules = [
    ...(contract.entity ?? []).map((e) => ({ ...e, source: "contract.entity" })),
    ...(options.expect ?? []),
  ];

  const findings = [];
  findings.push(...detectSoftError(resp, contract));
  const softFailed = findings.some((f) => f.id === IDS.SOFT_ERROR && f.severity === "error");
  const schema = detectSchema(body, contract, baseline);
  findings.push(...detectEntity(body, entityRules));
  findings.push(...schema.findings);
  if (!softFailed || isPlainObject(body) || Array.isArray(body)) {
    findings.push(...detectUnitDrift(body, contract, baseline, schema.renameMap));
  }

  const errors = findings.filter((f) => f.severity === "error");
  const ok = errors.length === 0;
  const counts = {};
  for (const f of errors) counts[f.id] = (counts[f.id] ?? 0) + 1;
  const summary = ok
    ? "Clean: no semantic bugs detected" + (findings.length ? " (" + findings.length + " warning)" : "") + "."
    : "Semantic bug detected: " + errors.length + " finding" + (errors.length === 1 ? "" : "s") + " ("
      + Object.entries(counts).map(([k, v]) => k + " x" + v).join(", ") + ").";

  return {
    ok,
    status: ok ? "clean" : "semantic_bug",
    httpStatus: resp.status,
    summary,
    findings,
  };
}
