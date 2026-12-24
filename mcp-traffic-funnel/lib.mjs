// mcp-traffic-funnel core. Zero dependencies, Node 22 built-ins only.
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

export const VERSION = "1.0.0";

export class UsageError extends Error {}

const METRICS_PATH = "/api/metrics";
export const STAGES = ["discovery", "initialize", "tools_list", "tools_call", "paid_402_challenges", "settled_payments"];
export const CURRENCIES = [
  "USD",
  "USDC",
  "XNO",
  "sats",
];
// Fixed-point decimal places per currency, listed one per entry below.
const SCALE = {
  USD: 2,
  USDC: 6,
  XNO: 6,
  sats: 0,
};

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function num(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/** Integer-like value as BigInt without float rounding; null otherwise. */
function bigIntOf(v) {
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return Number.isSafeInteger(v) ? BigInt(v) : Number.isInteger(v) ? BigInt(v.toFixed(0)) : null;
  if (typeof v === "string" && /^[+-]?\d+$/.test(v.trim())) return BigInt(v.trim());
  return null;
}

function pickBig(obj, keys) {
  if (!isObj(obj)) return null;
  const lower = new Map(Object.keys(obj).map((k) => [k.toLowerCase(), k]));
  for (const k of keys) {
    const real = lower.get(k.toLowerCase());
    if (real === undefined) continue;
    const n = bigIntOf(obj[real]);
    if (n !== null) return n;
  }
  return null;
}

function pick(obj, keys) {
  if (!isObj(obj)) return null;
  const lower = new Map(Object.keys(obj).map((k) => [k.toLowerCase(), k]));
  for (const k of keys) {
    const real = lower.get(k.toLowerCase());
    if (real === undefined) continue;
    const n = num(obj[real]);
    if (n !== null) return n;
  }
  return null;
}

function getKey(obj, key) {
  if (!isObj(obj)) return undefined;
  const lower = key.toLowerCase();
  for (const k of Object.keys(obj)) if (k.toLowerCase() === lower) return obj[k];
  return undefined;
}

// ---------- fixed-point money ----------

/** Parse a decimal amount (number or string) into integer units at the given scale. Extra digits are truncated. */
export function toUnits(value, scale) {
  let s;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    s = value.toFixed(Math.min(20, scale + 6));
  } else if (typeof value === "string") {
    s = value.trim().replace(/,/g, "");
  } else if (typeof value === "bigint") {
    s = value.toString();
  } else return null;
  const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[2] === "" && (m[3] ?? "") === "")) return null;
  const whole = m[2] || "0";
  const frac = (m[3] || "").padEnd(scale, "0").slice(0, scale);
  const units = BigInt(whole) * 10n ** BigInt(scale) + BigInt(frac || "0");
  return m[1] === "-" ? -units : units;
}

/** Format integer units at the given scale as an exact decimal string. */
export function fromUnits(units, scale) {
  const neg = units < 0n;
  const abs = neg ? -units : units;
  if (scale === 0) return (neg ? "-" : "") + abs.toString();
  const base = 10n ** BigInt(scale);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(scale, "0");
  return (neg ? "-" : "") + whole.toString() + "." + frac;
}

export function pct(part, whole) {
  if (whole === null || whole === undefined || whole <= 0) return null;
  return Math.round((part / whole) * 1000) / 10;
}

// ---------- route maps ----------

function routeCount(v) {
  const n = num(v);
  if (n !== null) return n;
  if (isObj(v)) return pick(v, ["count", "requests", "total", "hits"]) ?? 0;
  return 0;
}

function collectRoutes(root) {
  const out = [];
  for (const key of ["routes", "by_route", "byRoute", "paths", "endpoints"]) {
    const m = getKey(root, key);
    if (!isObj(m)) continue;
    for (const [k, v] of Object.entries(m)) out.push([k, routeCount(v)]);
  }
  return out;
}

const DISCOVERY_PATH = /\/\.well-known\/|\/llms(-full)?\.txt$|^\/$|\/mcp\.json$|\/agent-card\.json$|\/openapi\.json$/i;

// ---------- traffic buckets ----------

const EXT_NAMES = ["external", "ext", "public"];
const QA_NAMES = ["qa", "internal", "pilot_qa", "qa_excluded_traffic"];

function bucketRequests(v) {
  const n = num(v);
  if (n !== null) return n;
  if (isObj(v)) return pick(v, ["requests", "count", "total", "calls", "total_requests"]);
  return null;
}

function findBucket(obj, names) {
  if (!isObj(obj)) return null;
  for (const n of names) {
    const r = bucketRequests(getKey(obj, n));
    if (r !== null) return r;
  }
  return null;
}

const EXT_FLAT = ["external_requests", "total_external_requests", "total_external_checks", "external_calls", "requests_external"];
const QA_FLAT = ["qa_requests_excluded", "qa_excluded_requests", "qa_requests", "qa_excluded_count", "internal_requests", "qa_requests_excluded_total"];
const TOTAL_FLAT = ["total_requests", "requests_total", "requests", "total"];

function readTraffic(root) {
  let ext = findBucket(root, EXT_NAMES);
  let qa = findBucket(root, QA_NAMES);
  for (const key of ["traffic", "counts", "breakdown", "by_source", "sources"]) {
    if (ext !== null && qa !== null) break;
    const c = getKey(root, key);
    if (!isObj(c)) continue;
    if (ext === null) ext = findBucket(c, EXT_NAMES);
    if (qa === null) qa = findBucket(c, QA_NAMES);
  }
  if (ext === null) ext = pick(root, EXT_FLAT);
  if (qa === null) {
    qa = pick(root, QA_FLAT);
    const qe = getKey(root, "qa_excluded");
    if (qa === null && num(qe) !== null && typeof qe !== "boolean") qa = num(qe);
  }
  const total = pick(root, TOTAL_FLAT);
  const qaExcludedFlag = getKey(root, "qa_excluded") === true || typeof getKey(root, "excludes_header") === "string";
  let basis;
  if (ext !== null) basis = "explicit_external";
  else if (total !== null) {
    ext = qaExcludedFlag || qa === null ? total : Math.max(0, total - qa);
    basis = qaExcludedFlag ? "total_with_qa_excluded" : "total_requests";
  } else {
    ext = 0;
    basis = "none";
  }
  return { external: ext, qa_excluded: qa ?? 0, total_requests: total, basis };
}

// ---------- funnel ----------

function stageFromObject(f, names) {
  return pick(f, names);
}

function sumTools(root) {
  for (const key of ["mcp_tools", "by_tool", "tools", "tool_calls"]) {
    const m = getKey(root, key);
    if (!isObj(m)) continue;
    let s = 0;
    let any = false;
    for (const v of Object.values(m)) {
      const n = routeCount(v);
      if (num(v) !== null || isObj(v)) {
        s += n;
        any = true;
      }
    }
    if (any) return s;
  }
  return null;
}

function readFunnel(root, traffic) {
  const f = isObj(getKey(root, "funnel")) ? getKey(root, "funnel") : null;
  const routes = collectRoutes(root);
  const methods = ["mcp_methods", "methods", "rpc_methods", "by_method", "jsonrpc_methods"].map((k) => getKey(root, k)).find(isObj) || null;
  const byStatus = ["by_status", "statuses", "status_codes"].map((k) => getKey(root, k)).find(isObj) || null;
  const notes = [];

  const routeSum = (pred) => {
    let s = 0;
    let any = false;
    for (const [k, n] of routes) {
      const p = k.replace(/^(GET|POST|HEAD|DELETE|PUT|OPTIONS)\s+/i, "");
      if (pred(p, k)) {
        s += n;
        any = true;
      }
    }
    return any ? s : null;
  };

  const first = (...vals) => {
    for (const v of vals) if (v !== null && v !== undefined) return v;
    return 0;
  };

  const discovery = first(
    f && stageFromObject(f, ["discovery", "discoveries"]),
    pick(root, ["discovery", "discovery_requests", "discoveries"]),
    routeSum((p) => DISCOVERY_PATH.test(p)),
  );

  const initialize = first(
    f && stageFromObject(f, ["initialize", "mcp_initialize"]),
    pick(root, ["initialize", "mcp_initialize", "initializes", "initialize_calls", "mcp_initializes"]),
    methods && pick(methods, ["initialize"]),
  );

  const toolsList = first(
    f && stageFromObject(f, ["tools/list", "tools_list"]),
    pick(root, ["tools_list", "mcp_tools_list", "tools_list_calls", "toolsList"]),
    methods && pick(methods, ["tools/list", "tools_list"]),
  );

  const toolsCall = first(
    f && stageFromObject(f, ["tools/call", "tools_call"]),
    pick(root, ["tools_call", "mcp_tools_call", "tools_call_calls", "toolsCall", "tool_call_count"]),
    methods && pick(methods, ["tools/call", "tools_call"]),
    sumTools(root),
  );

  const paid402 = first(
    f && stageFromObject(f, ["402_challenge", "paid_402", "paid_402_challenges", "challenges_402", "402"]),
    pick(root, ["challenges_402", "paid_402_challenges", "paid_402", "http_402", "status_402", "deep_patch_402s", "watch_402_issued", "402_challenges", "payment_required", "challenges"]),
    byStatus && pick(byStatus, ["402"]),
  );

  const settled = first(
    f && stageFromObject(f, ["paid_conversion", "settled", "settled_payments", "paid"]),
    pick(root, ["settled_payments", "settled", "settlements", "paid_x402", "payments_settled", "paid_requests", "paid_conversions", "x402_settled", "paid_total"]),
  );

  if (!f && initialize === 0 && (routeSum((p) => /\/mcp\/?$/i.test(p)) !== null || pick(root, ["mcp_requests", "mcp_calls", "proxied_mcp_calls"]) !== null)) {
    notes.push("initialize not reported separately by this endpoint");
  }

  const counts = { discovery, initialize, tools_list: toolsList, tools_call: toolsCall, paid_402_challenges: paid402, settled_payments: settled };
  return { counts, notes };
}

export function funnelRows(counts) {
  const rows = [];
  let prev = null;
  for (const stage of STAGES) {
    const count = counts[stage] ?? 0;
    rows.push({ stage, count, step_conversion_pct: prev === null ? null : pct(count, prev) });
    prev = count;
  }
  return rows;
}

// ---------- revenue ----------

const CUR_ALIASES = {
  USD: ["usd", "usd_stripe", "stripe_usd", "usd_cents", "stripe", "card_usd"],
  USDC: ["usdc", "usdc_atomic", "usdc_base", "base_usdc"],
  XNO: ["xno", "nano", "xno_raw"],
  sats: ["sats", "sat", "satoshi", "satoshis", "btc_sats"],
};

function currencyOf(name) {
  const n = String(name).toLowerCase();
  for (const [cur, list] of Object.entries(CUR_ALIASES)) if (list.includes(n)) return cur;
  if (/^usd_/.test(n) && !/usdc/.test(n)) return "USD";
  if (/usdc/.test(n)) return "USDC";
  if (/^xno/.test(n) || /^nano/.test(n)) return "XNO";
  if (/sats?$/.test(n)) return "sats";
  return null;
}

function emptyLedger() {
  return Object.fromEntries(CURRENCIES.map((c) => [c, { units: 0n, settlements: 0, reported: false }]));
}

/** Read one currency value: number, decimal string, or object with amount/atomic/cents/count fields. */
function readAmount(cur, keyName, v) {
  const scale = SCALE[cur];
  let units = null;
  let settlements = 0;
  const key = String(keyName).toLowerCase();
  if (isObj(v)) {
    settlements = pick(v, ["settlements", "count", "payments", "settled", "transactions"]) ?? 0;
    const atomic = pickBig(v, ["atomic", "atomic_units", "base_units", "raw"]);
    const cents = pickBig(v, ["cents", "amount_cents", "minor"]);
    if (cur === "USDC" && atomic !== null) units = atomic;
    else if (cur === "USD" && cents !== null) units = cents;
    else if (cur === "sats" && atomic !== null) units = atomic;
    else {
      const amt = getKey(v, "amount") ?? getKey(v, "total") ?? getKey(v, "value") ?? getKey(v, "settled_amount");
      if (amt !== undefined) units = toUnits(amt, scale);
      else if (atomic !== null) units = atomic;
    }
    if (units === null && settlements > 0) units = 0n;
  } else {
    const isAtomic = /atomic|raw|base_units/.test(key);
    const isCents = /cents|minor/.test(key);
    if (isAtomic && cur !== "USD") {
      units = bigIntOf(v);
    } else if (isCents && cur === "USD") {
      units = bigIntOf(v);
    } else if (typeof v === "string" || typeof v === "number") {
      units = toUnits(v, scale);
    }
  }
  return units === null ? null : { units, settlements };
}

function readRevenue(root) {
  const ledger = emptyLedger();
  const add = (cur, r) => {
    if (!r) return;
    ledger[cur].units += r.units;
    ledger[cur].settlements += r.settlements;
    ledger[cur].reported = true;
  };

  // 1. Nested revenue-like containers keyed by currency.
  const containers = ["revenue", "revenues", "settled_revenue", "payments", "earnings", "income", "revenue_by_currency", "settlements_by_currency"]
    .map((k) => getKey(root, k))
    .filter((v) => isObj(v) || Array.isArray(v));
  for (const c of containers) {
    if (Array.isArray(c)) {
      for (const item of c) {
        if (!isObj(item)) continue;
        const cur = currencyOf(getKey(item, "currency") ?? getKey(item, "asset_symbol") ?? getKey(item, "unit") ?? "");
        if (cur) add(cur, readAmount(cur, cur, item));
      }
      continue;
    }
    for (const [k, v] of Object.entries(c)) {
      const cur = currencyOf(k);
      if (cur) add(cur, readAmount(cur, k, v));
    }
    const byCur = getKey(c, "by_currency");
    if (isObj(byCur)) for (const [k, v] of Object.entries(byCur)) {
      const cur = currencyOf(k);
      if (cur) add(cur, readAmount(cur, k, v));
    }
  }

  // 2. Flat fields at the root, only for currencies not already reported in a container.
  for (const [k, v] of Object.entries(root)) {
    const lk = k.toLowerCase();
    if (!/(revenue|settled|earned|income|paid_amount|amount)/.test(lk)) continue;
    if (/(count|requests|calls)$/.test(lk)) continue;
    const cur = currencyOf(lk.replace(/(revenue|settled|earned|income|paid_amount|amount|total|_)/g, (m) => (m === "_" ? "_" : ""))) || currencyOf(lk.split("_").find((p) => currencyOf(p)) || "");
    if (!cur || ledger[cur].reported) continue;
    add(cur, readAmount(cur, k, v));
  }
  return ledger;
}

function ledgerOut(ledger) {
  return CURRENCIES.map((c) => ({
    currency: c,
    amount: fromUnits(ledger[c].units, SCALE[c]),
    ...(c === "USDC" ? { atomic: ledger[c].units.toString() } : {}),
    settlements: ledger[c].settlements,
    reported: ledger[c].reported,
  }));
}

// ---------- normalize ----------

/** Parse JSON keeping integer literals beyond 2^53 exact (stored as their digit string). */
export function parseJsonExact(text) {
  return JSON.parse(text, (key, value, context) => {
    if (typeof value === "number" && !Number.isSafeInteger(value) && context && typeof context.source === "string" && /^-?\d+$/.test(context.source)) {
      return context.source;
    }
    return value;
  });
}

export function normalizeMetrics(raw, fallbackName = null) {
  if (!isObj(raw)) throw new Error("metrics body is not a JSON object");
  const root = isObj(raw.metrics) && !isObj(raw.funnel) ? { ...raw, ...raw.metrics } : raw;
  const traffic = readTraffic(root);
  const { counts, notes } = readFunnel(root, traffic);
  const ledger = readRevenue(root);
  const name = typeof root.service === "string" ? root.service : typeof root.name === "string" ? root.name : fallbackName;
  return {
    service: name,
    external: traffic.external,
    qa_excluded: traffic.qa_excluded,
    total_requests: traffic.total_requests,
    traffic_basis: traffic.basis,
    funnel: funnelRows(counts),
    revenue: ledgerOut(ledger),
    notes,
    _ledger: ledger,
    _counts: counts,
  };
}

// ---------- sources ----------

export function metricsUrl(input) {
  let raw = String(input || "").trim();
  if (!raw) throw new UsageError("empty source");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = "https://" + raw;
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new UsageError("invalid URL: " + input);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new UsageError("unsupported protocol in URL: " + input);
  const p = u.pathname.replace(/\/+$/, "");
  u.pathname = p.endsWith(METRICS_PATH) ? p : p + METRICS_PATH;
  return u.toString();
}

async function isFile(p) {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

function hostName(url) {
  try {
    const u = new URL(url);
    return u.hostname + (u.port ? ":" + u.port : "");
  } catch {
    return url;
  }
}

/** Load one source (URL or local JSON snapshot). Never throws for fetch failures; reports them on the row. */
export async function loadSource(source, { timeoutMs = 10000, fetchImpl = globalThis.fetch } = {}) {
  const started = performance.now();
  const row = { source, kind: null, ok: false, status: "ok", httpStatus: null, error: null, failure: null };
  const filePath = source.startsWith("file://") ? fileURLPath(source) : source;
  if (await isFile(filePath)) {
    row.kind = "file";
    let body;
    try {
      body = parseJsonExact(await readFile(filePath, "utf8"));
    } catch (err) {
      return { ...row, status: "invalid-json", error: "snapshot is not valid JSON: " + err.message, failure: "endpoint" };
    }
    try {
      const m = normalizeMetrics(body, path.basename(filePath));
      return { ...row, ...m, ok: true, name: m.service || path.basename(filePath) };
    } catch (err) {
      return { ...row, status: "invalid-json", error: err.message, failure: "endpoint" };
    }
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(source) && /[\\/]|\.json$/i.test(source)) {
    return { ...row, kind: "file", status: "missing-file", error: "file not found: " + source, failure: "usage" };
  }
  row.kind = "http";
  let url;
  try {
    url = metricsUrl(source);
  } catch (err) {
    throw err;
  }
  row.metricsUrl = url;
  const headers = { Accept: "application/json", "X-Pilot-QA": "1", "User-Agent": "mcp-traffic-funnel/" + VERSION };
  let res;
  try {
    res = await fetchImpl(url, { method: "GET", headers, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    return {
      ...row,
      status: timedOut ? "timeout" : "unreachable",
      error: timedOut ? "timeout after " + timeoutMs + " ms" : String(err?.cause?.code || err?.message || err),
      failure: "unreachable",
      latencyMs: Math.round(performance.now() - started),
    };
  }
  row.httpStatus = res.status;
  row.latencyMs = Math.round(performance.now() - started);
  if (!res.ok) return { ...row, status: "http-error", error: "HTTP " + res.status, failure: "endpoint" };
  let body;
  try {
    body = parseJsonExact(await res.text());
  } catch {
    return { ...row, status: "invalid-json", error: "response is not JSON", failure: "endpoint" };
  }
  try {
    const m = normalizeMetrics(body, hostName(url));
    return { ...row, ...m, ok: true, name: m.service || hostName(url) };
  } catch (err) {
    return { ...row, status: "invalid-json", error: err.message, failure: "endpoint" };
  }
}

function fileURLPath(s) {
  try {
    return decodeURIComponent(new URL(s).pathname);
  } catch {
    return s;
  }
}

function strip(row) {
  const { _ledger, _counts, ...rest } = row;
  return rest;
}

export async function buildReport(sources, { timeoutMs = 10000, minExternal = null, fetchImpl, now = () => new Date() } = {}) {
  if (!Array.isArray(sources) || sources.length === 0) throw new UsageError("provide at least one /api/metrics URL or JSON snapshot file");
  const rows = await Promise.all(sources.map((s) => loadSource(s, { timeoutMs, fetchImpl })));
  const okRows = rows.filter((r) => r.ok);

  const counts = Object.fromEntries(STAGES.map((s) => [s, 0]));
  const ledger = emptyLedger();
  let external = 0;
  let qa = 0;
  for (const r of okRows) {
    external += r.external;
    qa += r.qa_excluded;
    for (const s of STAGES) counts[s] += r._counts[s] ?? 0;
    for (const c of CURRENCIES) {
      ledger[c].units += r._ledger[c].units;
      ledger[c].settlements += r._ledger[c].settlements;
      ledger[c].reported = ledger[c].reported || r._ledger[c].reported;
    }
  }
  const belowMin = minExternal !== null && external < minExternal;
  const unreachable = rows.some((r) => r.failure === "unreachable");
  const usage = rows.some((r) => r.failure === "usage");
  const endpointFail = rows.some((r) => r.failure === "endpoint");
  const exitCode = unreachable || usage ? 2 : endpointFail || belowMin ? 1 : 0;

  return {
    tool: "mcp-traffic-funnel",
    version: VERSION,
    generated_at: now().toISOString(),
    ok: exitCode === 0,
    exit_code: exitCode,
    services: rows.map((r) => ({ ...strip(r), name: r.name || (r.kind === "http" ? hostName(r.metricsUrl || r.source) : path.basename(r.source)) })),
    aggregate: {
      sources: rows.length,
      ok_sources: okRows.length,
      failed_sources: rows.length - okRows.length,
      external,
      qa_excluded: qa,
      funnel: funnelRows(counts),
      revenue: ledgerOut(ledger),
      min_external: minExternal,
      below_min_external: belowMin,
    },
  };
}

// ---------- rendering ----------

const int = (n) => (n === null || n === undefined ? "-" : Number(n).toLocaleString("en-US"));
const pc = (n) => (n === null || n === undefined ? "-" : n.toFixed(1) + "%");
const padR = (s, n) => String(s).padEnd(n);
const padL = (s, n) => String(s).padStart(n);

function funnelTable(rows, indent = "  ") {
  const out = [indent + padR("stage", 22) + padL("count", 10) + padL("step conv", 12)];
  for (const r of rows) out.push(indent + padR(r.stage, 22) + padL(int(r.count), 10) + padL(pc(r.step_conversion_pct), 12));
  return out;
}

function revenueLines(rev, indent = "  ") {
  return rev.map((r) => indent + padR(r.currency, 6) + padL(r.amount, 22) + "   settlements " + int(r.settlements) + (r.reported ? "" : "   (not reported)"));
}

export function formatTable(rep) {
  const out = [];
  out.push("mcp-traffic-funnel " + rep.version + "   generated " + rep.generated_at);
  out.push("");
  const head = ["service", "status", "external", "qa_excluded", ...STAGES];
  const body = rep.services.map((s) => [
    s.name,
    s.ok ? "ok" : s.status,
    s.ok ? int(s.external) : "-",
    s.ok ? int(s.qa_excluded) : "-",
    ...STAGES.map((st) => (s.ok ? int(s.funnel.find((f) => f.stage === st).count) : "-")),
  ]);
  const a = rep.aggregate;
  const total = ["AGGREGATE", a.ok_sources + "/" + a.sources + " ok", int(a.external), int(a.qa_excluded), ...STAGES.map((st) => int(a.funnel.find((f) => f.stage === st).count))];
  const all = [head, ...body, total];
  const w = head.map((_, i) => Math.max(...all.map((r) => String(r[i]).length)));
  const line = (r) => r.map((c, i) => (i <= 1 ? padR(c, w[i]) : padL(c, w[i]))).join("  ");
  out.push("Services");
  out.push("  " + line(head));
  for (const r of body) out.push("  " + line(r));
  out.push("  " + line(total));
  out.push("");
  for (const s of rep.services) {
    if (!s.ok) {
      out.push("FAIL " + s.name + ": " + s.error + " (" + (s.metricsUrl || s.source) + ")");
      continue;
    }
    out.push("Funnel: " + s.name + "   external " + int(s.external) + "   qa_excluded " + int(s.qa_excluded));
    out.push(...funnelTable(s.funnel));
    out.push("  Revenue by currency");
    out.push(...revenueLines(s.revenue, "    "));
    for (const n of s.notes || []) out.push("  note: " + n);
    out.push("");
  }
  if (rep.services.length > 1) {
    out.push("Aggregate funnel");
    out.push(...funnelTable(a.funnel));
    out.push("  Aggregate revenue by currency");
    out.push(...revenueLines(a.revenue, "    "));
    out.push("");
  }
  if (a.below_min_external) out.push("FAIL external " + int(a.external) + " is below --min-external " + int(a.min_external));
  out.push(rep.ok ? "Result: OK" : "Result: attention needed (exit " + rep.exit_code + ")");
  return out.join("\n") + "\n";
}

function mdFunnel(rows) {
  const out = ["| Stage | Count | Step conversion |", "|---|---:|---:|"];
  for (const r of rows) out.push("| " + r.stage + " | " + int(r.count) + " | " + pc(r.step_conversion_pct) + " |");
  return out;
}

function mdRevenue(rev) {
  const out = ["| Currency | Amount | Settlements | Reported |", "|---|---:|---:|---|"];
  for (const r of rev) out.push("| " + r.currency + " | " + r.amount + " | " + int(r.settlements) + " | " + (r.reported ? "yes" : "no") + " |");
  return out;
}

export function formatMarkdown(rep) {
  const out = [];
  const a = rep.aggregate;
  out.push("# mcp-traffic-funnel report", "");
  out.push("Generated " + rep.generated_at + ". Sources " + a.ok_sources + "/" + a.sources + " ok. External " + int(a.external) + ", qa_excluded " + int(a.qa_excluded) + ".", "");
  for (const s of rep.services) {
    out.push("## " + s.name, "");
    if (!s.ok) {
      out.push("FAIL: " + s.error + " (" + (s.metricsUrl || s.source) + ")", "");
      continue;
    }
    out.push("External " + int(s.external) + ", qa_excluded " + int(s.qa_excluded) + ".", "");
    out.push(...mdFunnel(s.funnel), "", "Revenue by currency", "", ...mdRevenue(s.revenue), "");
  }
  if (rep.services.length > 1) {
    out.push("## Aggregate", "", ...mdFunnel(a.funnel), "", "Aggregate revenue by currency", "", ...mdRevenue(a.revenue), "");
  }
  if (a.below_min_external) out.push("FAIL: external " + int(a.external) + " is below --min-external " + int(a.min_external), "");
  out.push(rep.ok ? "Result: OK" : "Result: attention needed (exit " + rep.exit_code + ")");
  return out.join("\n") + "\n";
}
