// mcp-load-latency-check library. Node 22 built-ins only. Read-only probes.

export const VERSION = "1.0.0";
export const TOOL = "mcp-load-latency-check";
export const METHODS = ["initialize", "tools/list", "ping", "healthz"];
export const QA_HEADER = "x-pilot-qa";

export class UsageError extends Error {}

export const DEFAULTS = { requests: 10, concurrency: 2, warmup: 1, method: "initialize", timeoutMs: 10000 };

export function round3(x) {
  return Math.round(x * 1000) / 1000;
}

// Nearest-rank percentile on an ascending-sorted array. p in 0..100.
export function percentile(sortedAsc, p) {
  const n = sortedAsc.length;
  if (n === 0) return null;
  if (p <= 0) return sortedAsc[0];
  const rank = Math.ceil((p / 100) * n);
  return sortedAsc[Math.min(n, Math.max(1, rank)) - 1];
}

export function computeStats(samples) {
  const sorted = samples.map((s) => s.ms).sort((a, b) => a - b);
  const n = sorted.length;
  const ok = samples.filter((s) => s.ok).length;
  const errors = n - ok;
  const statusHistogram = {};
  const errorKinds = {};
  for (const s of samples) {
    const key = s.status === null || s.status === undefined ? "no_response" : String(s.status);
    statusHistogram[key] = (statusHistogram[key] || 0) + 1;
    if (!s.ok && s.error) errorKinds[s.error] = (errorKinds[s.error] || 0) + 1;
  }
  const mean = n ? sorted.reduce((a, b) => a + b, 0) / n : null;
  return {
    count: n,
    ok,
    errors,
    errorRate: n ? Math.round((errors / n) * 10000) / 10000 : null,
    latencyMs: n
      ? {
          min: round3(sorted[0]),
          mean: round3(mean),
          p50: round3(percentile(sorted, 50)),
          p95: round3(percentile(sorted, 95)),
          p99: round3(percentile(sorted, 99)),
          max: round3(sorted[n - 1]),
        }
      : { min: null, mean: null, p50: null, p95: null, p99: null, max: null },
    statusHistogram,
    errorKinds,
  };
}

export function parseHeader(raw) {
  const i = raw.indexOf(":");
  if (i <= 0) throw new UsageError("--header must be \"Name: Value\", got " + JSON.stringify(raw));
  const name = raw.slice(0, i).trim();
  const value = raw.slice(i + 1).trim();
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new UsageError("invalid header name " + JSON.stringify(name));
  if (/[\r\n]/.test(value)) throw new UsageError("invalid header value for " + name);
  return [name.toLowerCase(), value];
}

export function parseUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new UsageError("invalid URL " + JSON.stringify(raw)); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new UsageError("URL must use http or https");
  return u;
}

// healthz lives at the origin root: /mcp, /mcp/, and / become /healthz.
export function healthzUrl(u) {
  const h = new URL(u.href);
  h.pathname = u.pathname.replace(/\/(mcp)?\/?$/, "") + "/healthz";
  h.search = "";
  h.hash = "";
  return h;
}

export function rpcBody(method, id) {
  if (method === "initialize") {
    return {
      jsonrpc: "2.0", id, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: TOOL, version: VERSION } },
    };
  }
  return { jsonrpc: "2.0", id, method, params: {} };
}

// Parse a JSON body or an SSE stream; return the JSON-RPC message matching id when possible.
export function parseRpcPayload(text, contentType, id) {
  const candidates = [];
  if (/text\/event-stream/i.test(contentType || "") || /^\s*(event|data|id|retry):/m.test(text)) {
    let dataLines = [];
    const flush = () => {
      if (dataLines.length) {
        try { candidates.push(JSON.parse(dataLines.join("\n"))); } catch { /* skip non-JSON event */ }
      }
      dataLines = [];
    };
    for (const line of text.split(/\r\n|\r|\n/)) {
      if (line === "") { flush(); continue; }
      if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    flush();
  } else {
    try {
      const j = JSON.parse(text);
      if (Array.isArray(j)) candidates.push(...j);
      else candidates.push(j);
    } catch { /* not JSON */ }
  }
  if (!candidates.length) return null;
  return candidates.find((m) => m && m.id === id) || candidates.find((m) => m && (m.result !== undefined || m.error !== undefined)) || candidates[0];
}

export async function probeOnce(target, opts, id, session) {
  const headers = { ...opts.headers, [QA_HEADER]: "1" };
  let url = target;
  const init = { method: "POST", headers, redirect: "follow" };
  if (opts.method === "healthz") {
    url = healthzUrl(target);
    init.method = "GET";
  } else {
    headers["content-type"] = "application/json";
    headers["accept"] = "application/json, text/event-stream";
    if (session.id) headers["mcp-session-id"] = session.id;
    if (session.protocol) headers["mcp-protocol-version"] = session.protocol;
    init.body = JSON.stringify(rpcBody(opts.method, id));
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs);
  init.signal = ac.signal;
  const t0 = performance.now();
  let status = null;
  let ok = false;
  let error = null;
  try {
    const res = await fetch(url, init);
    status = res.status;
    const sid = res.headers.get("mcp-session-id");
    if (sid) session.id = sid;
    const text = await res.text();
    if (res.status < 200 || res.status > 299) {
      error = "http_" + res.status;
    } else if (opts.method === "healthz") {
      ok = true;
    } else {
      const msg = parseRpcPayload(text, res.headers.get("content-type"), id);
      if (!msg) error = "unparseable_response";
      else if (msg.error) error = "jsonrpc_error_" + (msg.error.code ?? "unknown");
      else if (msg.result === undefined) error = "missing_result";
      else {
        ok = true;
        if (opts.method === "initialize" && msg.result && typeof msg.result.protocolVersion === "string") {
          session.protocol = msg.result.protocolVersion;
        }
      }
    }
  } catch (e) {
    if (ac.signal.aborted) error = "timeout";
    else error = "network_error:" + ((e && e.cause && e.cause.code) || (e && e.code) || (e && e.message) || "unknown");
  } finally {
    clearTimeout(timer);
  }
  const ms = performance.now() - t0;
  return { status, ok, error, ms, sessionId: session.id || null };
}

async function runPool(total, concurrency, fn) {
  const results = new Array(total);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, total) }, async () => {
    while (next < total) {
      const i = next++;
      results[i] = await fn(i);
    }
  });
  await Promise.all(workers);
  return results;
}

export function evaluateSlos(stats, slos) {
  const checks = [];
  if (slos.maxP95Ms !== undefined) {
    checks.push({ name: "p95", limit: slos.maxP95Ms, actual: stats.latencyMs.p95, pass: stats.latencyMs.p95 !== null && stats.latencyMs.p95 <= slos.maxP95Ms });
  }
  if (slos.maxP99Ms !== undefined) {
    checks.push({ name: "p99", limit: slos.maxP99Ms, actual: stats.latencyMs.p99, pass: stats.latencyMs.p99 !== null && stats.latencyMs.p99 <= slos.maxP99Ms });
  }
  if (slos.maxErrorRate !== undefined) {
    checks.push({ name: "errorRate", limit: slos.maxErrorRate, actual: stats.errorRate, pass: stats.errorRate !== null && stats.errorRate <= slos.maxErrorRate });
  }
  checks.push({ name: "atLeastOneSuccess", limit: 1, actual: stats.ok, pass: stats.ok >= 1 });
  return checks;
}

export async function benchmark(target, opts) {
  const session = { id: null, protocol: null };
  let idSeq = 1;
  const warmupSamples = await runPool(opts.warmup, opts.concurrency, () => probeOnce(target, opts, idSeq++, session));
  const t0 = performance.now();
  const samples = await runPool(opts.requests, opts.concurrency, () => probeOnce(target, opts, idSeq++, session));
  const elapsedMs = performance.now() - t0;
  const stats = computeStats(samples);
  const sloChecks = evaluateSlos(stats, opts.slos);
  const verdict = sloChecks.every((c) => c.pass) ? "PASS" : "FAIL";
  return {
    tool: TOOL,
    version: VERSION,
    url: target.href,
    probeUrl: (opts.method === "healthz" ? healthzUrl(target) : target).href,
    method: opts.method,
    config: { requests: opts.requests, concurrency: opts.concurrency, warmup: opts.warmup, timeoutMs: opts.timeoutMs },
    warmup: { requests: opts.warmup, ok: warmupSamples.filter((s) => s.ok).length },
    sessionId: session.id,
    protocolVersion: session.protocol,
    elapsedMs: round3(elapsedMs),
    rps: elapsedMs > 0 ? round3((stats.count / elapsedMs) * 1000) : null,
    ...stats,
    slos: opts.slos,
    sloChecks,
    breaches: sloChecks.filter((c) => !c.pass).map((c) => c.name),
    verdict,
    exitCode: verdict === "PASS" ? 0 : 1,
  };
}

export function formatText(r) {
  const L = r.latencyMs;
  const f = (x) => (x === null ? "n/a" : x.toFixed(3));
  const rows = [
    ["min", f(L.min)], ["mean", f(L.mean)], ["p50", f(L.p50)], ["p95", f(L.p95)], ["p99", f(L.p99)], ["max", f(L.max)],
  ];
  const lines = [];
  lines.push(`${TOOL} ${VERSION}`);
  lines.push(`Target:       ${r.probeUrl} (${r.method === "healthz" ? "GET healthz" : "POST " + r.method})`);
  lines.push(`Load:         ${r.config.requests} requests, concurrency ${r.config.concurrency}, warmup ${r.config.warmup} (excluded), timeout ${r.config.timeoutMs} ms`);
  if (r.sessionId) lines.push(`Session:      Mcp-Session-Id ${r.sessionId}`);
  lines.push("");
  lines.push("Latency (ms)");
  lines.push("  metric      value");
  lines.push("  ----------  ----------");
  for (const [k, v] of rows) lines.push("  " + k.padEnd(10) + "  " + v.padStart(10));
  lines.push("");
  lines.push(`Requests:     ${r.count} measured, ${r.ok} ok, ${r.errors} errors, error rate ${r.errorRate === null ? "n/a" : r.errorRate}`);
  lines.push(`Throughput:   ${r.rps === null ? "n/a" : r.rps} req/s over ${r.elapsedMs.toFixed(3)} ms`);
  lines.push(`Status codes: ${Object.entries(r.statusHistogram).map(([k, v]) => k + "=" + v).join(", ") || "none"}`);
  const ek = Object.entries(r.errorKinds);
  if (ek.length) lines.push(`Errors:       ${ek.map(([k, v]) => k + "=" + v).join(", ")}`);
  lines.push("");
  lines.push("SLO checks");
  for (const c of r.sloChecks) {
    const label = c.name === "atLeastOneSuccess" ? "ok >= 1" : c.name + " <= " + c.limit;
    lines.push(`  [${c.pass ? "PASS" : "FAIL"}] ${label} (actual ${c.actual === null ? "n/a" : typeof c.actual === "number" && c.name !== "errorRate" && c.name !== "atLeastOneSuccess" ? c.actual.toFixed(3) : c.actual})`);
  }
  lines.push("");
  lines.push(`Verdict:      ${r.verdict}` + (r.breaches.length ? " (" + r.breaches.join(", ") + ")" : ""));
  return lines.join("\n");
}
