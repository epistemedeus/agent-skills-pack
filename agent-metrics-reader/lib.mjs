// agent-metrics-reader core. Zero dependencies, Node 22 built-ins only.
import { readFile } from "node:fs/promises";

export const VERSION = "1.0.0";

export class UsageError extends Error {}

const METRICS_PATH = "/api/metrics";

/** Append /api/metrics to a base service URL; keep it when already present. */
export function metricsUrl(input) {
  let raw = String(input || "").trim();
  if (!raw) throw new UsageError("empty service URL");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = "https://" + raw;
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new UsageError(`invalid URL: ${input}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new UsageError(`unsupported protocol in URL: ${input}`);
  }
  const path = u.pathname.replace(/\/+$/, "");
  if (!path.endsWith(METRICS_PATH)) u.pathname = path + METRICS_PATH;
  else u.pathname = path;
  return u.toString();
}

function num(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function isObj(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** First numeric value found under any of the given keys. */
function pick(obj, keys) {
  if (!isObj(obj)) return null;
  for (const k of keys) {
    const n = num(obj[k]);
    if (n !== null) return n;
  }
  return null;
}

const REQ_KEYS = ["requests", "calls", "count", "total", "total_requests", "totalRequests", "request_count", "requestCount"];
const CALLER_KEYS = ["unique_callers", "uniqueCallers", "callers", "unique_hosts_scanned"];
const ERR_KEYS = ["errors", "error_count", "errorCount", "errors_total", "status_5xx"];
const P95_KEYS = ["p95_ms", "p95Ms", "latency_p95_ms"];

const EXT_NAMES = ["external", "ext", "public", "agent", "agents"];
const QA_NAMES = ["qa", "internal", "synthetic", "smoke", "test", "pilot_qa"];
const flat = (names, suffixes) => names.flatMap((n) => suffixes.map((s) => n + s));

const EXT_FLAT = [
  ...flat(EXT_NAMES, ["_requests", "Requests", "_calls", "Calls", "_traffic", "Traffic"]),
  "total_external_checks",
];
const QA_FLAT = [
  ...flat(QA_NAMES, ["_requests", "Requests", "_calls", "Calls", "_traffic", "Traffic"]),
  "qa_requests_excluded",
  "qa_excluded_requests",
  "qaRequestsExcluded",
];
const TOTAL_FLAT = ["total_requests", "totalRequests", "requests", "requests_total", "total"];
const UPTIME_KEYS = ["uptime_sec", "uptime_s", "uptimeSec", "uptime_seconds", "uptimeSeconds", "uptime"];
const ERR_FLAT = ["errors", "error_count", "errorCount", "total_errors", "errors_total", "status_5xx", "http_5xx"];

function readBucket(v) {
  if (v === undefined || v === null) return null;
  const n = num(v);
  if (n !== null) return { requests: n, uniqueCallers: null, errors: null, p95Ms: null };
  if (!isObj(v)) return null;
  const requests = pick(v, REQ_KEYS);
  if (requests === null && pick(v, CALLER_KEYS) === null) return null;
  return {
    requests: requests ?? 0,
    uniqueCallers: pick(v, CALLER_KEYS),
    errors: pick(v, ERR_KEYS),
    p95Ms: pick(v, P95_KEYS),
  };
}

function findNamed(container, names) {
  if (!isObj(container)) return null;
  const lower = new Map(Object.keys(container).map((k) => [k.toLowerCase(), k]));
  for (const n of names) {
    const k = lower.get(n);
    if (k !== undefined) {
      const b = readBucket(container[k]);
      if (b) return b;
    }
  }
  return null;
}

function pct(part, whole) {
  if (!whole || whole <= 0) return 0;
  return Math.round((part / whole) * 1000) / 10;
}

/**
 * Normalize any supported /api/metrics JSON shape into
 * { service, external, qa, totalRequests, externalSharePct, qaSharePct, errors, uniqueCallers, p95Ms, uptimeSec, shape }.
 */
export function normalizeMetrics(raw) {
  if (!isObj(raw)) throw new Error("metrics body is not a JSON object");
  const root = isObj(raw.metrics) ? { ...raw, ...raw.metrics } : raw;

  // 1. Explicit nested buckets: root.external / root.qa, or traffic.*, or counts.*
  let ext = findNamed(root, EXT_NAMES);
  let qa = findNamed(root, QA_NAMES);
  let shape = ext || qa ? "nested" : null;
  for (const key of ["traffic", "counts", "breakdown", "by_source", "bySource", "sources", "requests"]) {
    if ((ext || qa) || !isObj(root[key])) continue;
    ext = findNamed(root[key], EXT_NAMES);
    qa = findNamed(root[key], QA_NAMES);
    if (ext || qa) shape = `nested.${key}`;
  }

  // 2. Flat counters: external_requests / qa_requests / externalRequests ...
  let extN = ext ? ext.requests : null;
  let qaN = qa ? qa.requests : null;
  if (extN === null) {
    extN = pick(root, EXT_FLAT);
    if (extN === null && isObj(root.counts)) extN = pick(root.counts, EXT_FLAT);
    if (extN !== null && !shape) shape = "flat";
  }
  if (qaN === null) {
    qaN = pick(root, QA_FLAT);
    if (qaN === null && isObj(root.counts)) qaN = pick(root.counts, QA_FLAT);
    if (qaN !== null && !shape) shape = "flat";
  }

  let total = pick(root, TOTAL_FLAT);
  if (total === null && isObj(root.counts)) total = pick(root.counts, TOTAL_FLAT);

  // 3. Totals where QA traffic was excluded at record time (X-Pilot-QA: 1 header):
  //    total_requests counts external traffic only.
  const qaExcluded = root.qa_excluded === true || root.qaExcluded === true;
  if (extN === null && total !== null) {
    extN = qaExcluded || qaN === null ? total : Math.max(0, total - qaN);
    if (!shape) shape = qaExcluded ? "qa-excluded-total" : "total-only";
  }
  if (extN === null) {
    extN = 0;
    if (!shape) shape = "unknown";
  }
  if (qaN === null) qaN = 0;

  // Total covers both buckets when QA is reported separately.
  const sumBuckets = extN + qaN;
  if (total === null || (qaN > 0 && total < sumBuckets)) total = sumBuckets;
  else if (qaN === 0 && total < extN) total = extN;

  const errors =
    (ext?.errors ?? null) !== null || (qa?.errors ?? null) !== null
      ? (ext?.errors ?? 0) + (qa?.errors ?? 0)
      : pick(root, ERR_FLAT) ?? 0;

  return {
    service: typeof root.service === "string" ? root.service : typeof root.name === "string" ? root.name : null,
    totalRequests: total,
    external: extN,
    qa: qaN,
    externalSharePct: pct(extN, total),
    qaSharePct: pct(qaN, total),
    errors,
    uniqueCallers: ext?.uniqueCallers ?? pick(root, ["unique_callers", "uniqueCallers", "unique_hosts_scanned"]),
    p95Ms: ext?.p95Ms ?? pick(root, P95_KEYS),
    uptimeSec: pick(root, UPTIME_KEYS),
    qaExcluded,
    shape: shape || "unknown",
  };
}

/** Load targets from a services JSON file: array or { services: [...] } of strings or { name, url, token }. */
export async function loadServicesFile(file) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    throw new UsageError(`cannot read services file ${file}: ${err.message}`);
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new UsageError(`services file ${file} is not valid JSON: ${err.message}`);
  }
  const list = Array.isArray(doc) ? doc : isObj(doc) && Array.isArray(doc.services) ? doc.services : null;
  if (!list) throw new UsageError(`services file ${file} must be an array or { "services": [...] }`);
  return list.map((item, i) => {
    if (typeof item === "string") return { name: null, url: item, token: null };
    if (isObj(item) && typeof item.url === "string") {
      return { name: typeof item.name === "string" ? item.name : typeof item.id === "string" ? item.id : null, url: item.url, token: typeof item.token === "string" ? item.token : null };
    }
    throw new UsageError(`services file ${file}: entry ${i} must be a URL string or { "url": ... }`);
  });
}

function defaultName(url) {
  try {
    const u = new URL(url);
    return u.hostname + (u.port ? ":" + u.port : "");
  } catch {
    return url;
  }
}

/** Poll one target. Never throws; failures are reported in the returned row. */
export async function pollOne(target, { token = null, timeoutMs = 5000, fetchImpl = globalThis.fetch } = {}) {
  const started = performance.now();
  const row = {
    name: target.name || null,
    url: target.url,
    metricsUrl: null,
    ok: false,
    status: "unreachable",
    httpStatus: null,
    latencyMs: null,
    error: null,
  };
  try {
    row.metricsUrl = metricsUrl(target.url);
  } catch (err) {
    return { ...row, status: "invalid-url", error: err.message, latencyMs: 0, ...emptyCounters() };
  }
  const headers = { Accept: "application/json", "X-Pilot-QA": "1", "User-Agent": `agent-metrics-reader/${VERSION}` };
  const bearer = target.token || token;
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  let res;
  try {
    res = await fetchImpl(row.metricsUrl, { method: "GET", headers, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const latencyMs = Math.round(performance.now() - started);
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    return { ...row, status: timedOut ? "timeout" : "unreachable", error: timedOut ? `timeout after ${timeoutMs} ms` : String(err?.cause?.code || err?.message || err), latencyMs, ...emptyCounters() };
  }
  const latencyMs = Math.round(performance.now() - started);
  row.httpStatus = res.status;
  row.latencyMs = latencyMs;
  if (!res.ok) {
    const status = res.status === 401 || res.status === 403 ? "unauthorized" : "http-error";
    return { ...row, status, error: `HTTP ${res.status}`, ...emptyCounters() };
  }
  let body;
  try {
    body = JSON.parse(await res.text());
  } catch {
    return { ...row, status: "invalid-json", error: "response is not JSON", ...emptyCounters() };
  }
  let m;
  try {
    m = normalizeMetrics(body);
  } catch (err) {
    return { ...row, status: "invalid-json", error: err.message, ...emptyCounters() };
  }
  return { ...row, ...m, ok: true, status: "ok", name: row.name || m.service };
}

function emptyCounters() {
  return { totalRequests: 0, external: 0, qa: 0, externalSharePct: 0, qaSharePct: 0, errors: 0, uniqueCallers: null, p95Ms: null, uptimeSec: null };
}

/**
 * Poll all targets in parallel and roll up totals.
 * minExternal: fail (ok=false) when aggregate external requests are below this number.
 */
export async function pollAll(targets, { token = null, timeoutMs = 5000, minExternal = null, fetchImpl, now = () => new Date() } = {}) {
  if (!Array.isArray(targets) || targets.length === 0) throw new UsageError("provide at least one service URL or --services <file.json>");
  const services = await Promise.all(targets.map((t) => pollOne(typeof t === "string" ? { name: null, url: t } : t, { token, timeoutMs, fetchImpl })));
  for (const s of services) if (!s.name) s.name = defaultName(s.metricsUrl || s.url);

  const healthy = services.filter((s) => s.ok);
  const sum = (k) => healthy.reduce((a, s) => a + (s[k] || 0), 0);
  const totalRequests = sum("totalRequests");
  const external = sum("external");
  const qa = sum("qa");
  const belowMinExternal = minExternal !== null && external < minExternal;
  const totals = {
    services: services.length,
    healthy: healthy.length,
    failing: services.length - healthy.length,
    totalRequests,
    external,
    qa,
    externalSharePct: pct(external, totalRequests),
    qaSharePct: pct(qa, totalRequests),
    errors: sum("errors"),
    minExternal,
    belowMinExternal,
  };
  return {
    ok: totals.failing === 0 && !belowMinExternal,
    polledAt: now().toISOString(),
    totals,
    services,
  };
}

function fmt(n) {
  return n === null || n === undefined ? "-" : typeof n === "number" ? n.toLocaleString("en-US") : String(n);
}

/** Render the report as an ASCII table with a TOTAL row. */
export function formatTable(report) {
  const head = ["Service", "Status", "Latency ms", "Total", "External", "QA", "External %", "Errors"];
  const rows = report.services.map((s) => [
    s.name,
    s.ok ? "ok" : s.httpStatus ? `${s.status} (${s.httpStatus})` : s.status,
    s.latencyMs === null ? "-" : String(s.latencyMs),
    s.ok ? fmt(s.totalRequests) : "-",
    s.ok ? fmt(s.external) : "-",
    s.ok ? fmt(s.qa) : "-",
    s.ok ? s.externalSharePct.toFixed(1) : "-",
    s.ok ? fmt(s.errors) : "-",
  ]);
  const t = report.totals;
  const totalRow = ["TOTAL", `${t.healthy}/${t.services} ok`, "", fmt(t.totalRequests), fmt(t.external), fmt(t.qa), t.externalSharePct.toFixed(1), fmt(t.errors)];
  const all = [head, ...rows, totalRow];
  const widths = head.map((_, i) => Math.max(...all.map((r) => String(r[i]).length)));
  const line = (r) => "| " + r.map((c, i) => (i <= 1 ? String(c).padEnd(widths[i]) : String(c).padStart(widths[i]))).join(" | ") + " |";
  const sep = "+" + widths.map((w) => "-".repeat(w + 2)).join("+") + "+";
  const out = [sep, line(head), sep, ...rows.map(line), sep, line(totalRow), sep];
  out.push(`Polled at ${report.polledAt}. External share ${t.externalSharePct.toFixed(1)}%, QA share ${t.qaSharePct.toFixed(1)}%.`);
  for (const s of report.services) if (!s.ok) out.push(`FAIL ${s.name}: ${s.error} (${s.metricsUrl || s.url})`);
  if (t.belowMinExternal) out.push(`FAIL external requests ${fmt(t.external)} are below --min-external ${fmt(t.minExternal)}`);
  out.push(report.ok ? "Result: all services healthy" : "Result: attention needed");
  return out.join("\n") + "\n";
}
