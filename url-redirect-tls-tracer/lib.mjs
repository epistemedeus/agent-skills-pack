// url-redirect-tls-tracer library. Zero dependencies, Node 22 built-ins only.
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { performance } from "node:perf_hooks";

export const VERSION = "0.9.0";
export const TOOL = "url-redirect-tls-tracer";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function parseHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

function nameOf(obj) {
  if (!obj || typeof obj !== "object") return null;
  const parts = [];
  for (const k of ["CN", "O", "OU"]) if (obj[k]) parts.push(`${k}=${[].concat(obj[k]).join("/")}`);
  return parts.length ? parts.join(", ") : null;
}

export function inspectTls(url, { timeoutMs = 10000, now = Date.now() } = {}) {
  const u = new URL(url);
  const port = u.port ? Number(u.port) : 443;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const isIp = /^[\d.]+$/.test(host) || host.includes(":");
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const socket = tls.connect({
      host,
      port,
      servername: isIp ? undefined : host,
      rejectUnauthorized: false,
      ALPNProtocols: ["h2", "http/1.1"],
    });
    socket.setTimeout(timeoutMs, () => { socket.destroy(); finish({ error: `TLS handshake timed out after ${timeoutMs} ms` }); });
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate();
      const cipher = socket.getCipher();
      const validTo = cert && cert.valid_to ? cert.valid_to : null;
      const expiry = validTo ? Date.parse(validTo) : NaN;
      const validFrom = cert && cert.valid_from ? cert.valid_from : null;
      const start = validFrom ? Date.parse(validFrom) : NaN;
      const info = {
        protocol: socket.getProtocol(),
        cipher: cipher ? cipher.name : null,
        alpn: socket.alpnProtocol || null,
        subject: nameOf(cert?.subject),
        issuer: nameOf(cert?.issuer),
        subjectAltName: cert?.subjectaltname ?? null,
        validFrom,
        validTo,
        daysRemaining: Number.isFinite(expiry) ? Math.floor((expiry - now) / 86_400_000) : null,
        notYetValid: Number.isFinite(start) ? start > now : false,
        authorized: socket.authorized,
        authorizationError: socket.authorized ? null : String(socket.authorizationError ?? "unknown"),
      };
      socket.end();
      finish(info);
    });
    socket.once("error", (e) => finish({ error: `TLS error: ${e.code || e.message}` }));
  });
}

export function requestOnce(url, { method = "GET", timeoutMs = 10000 } = {}) {
  return new Promise((resolve) => {
    const u = new URL(url);
    const mod = u.protocol === "https:" ? https : http;
    const started = performance.now();
    const req = mod.request(u, {
      method,
      headers: { "user-agent": `${TOOL}/${VERSION}`, "x-pilot-qa": "1", accept: "*/*" },
      rejectUnauthorized: false,
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`request timed out after ${timeoutMs} ms`)));
    req.on("response", (res) => {
      const durationMs = Math.round((performance.now() - started) * 10) / 10;
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, durationMs }));
      res.on("error", () => resolve({ status: res.statusCode, headers: res.headers, durationMs }));
    });
    req.on("error", (e) => resolve({ error: e.code || e.message, durationMs: Math.round((performance.now() - started) * 10) / 10 }));
    req.end();
  });
}

export function locationKind(location) {
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(location) ? "absolute" : "relative";
}

const normalize = (url) => {
  const u = new URL(url);
  u.hash = "";
  return u.href;
};

export async function trace(input, options = {}) {
  const {
    maxHops = 10,
    warnHops = 3,
    minTlsDays = 14,
    skipTls = false,
    method = "GET",
    timeoutMs = 10000,
    now = Date.now(),
  } = options;
  const started = performance.now();
  const findings = [];
  const hops = [];
  const add = (level, code, message, hopIndex) => findings.push({ level, code, message, ...(hopIndex === undefined ? {} : { hopIndex }) });
  const report = {
    tool: TOOL,
    version: VERSION,
    input,
    method,
    hops,
    findings,
    redirectCount: 0,
    finalUrl: null,
    finalStatus: null,
    totalMs: 0,
    verdict: "FAIL",
  };
  const finish = () => {
    report.totalMs = Math.round((performance.now() - started) * 10) / 10;
    report.verdict = findings.some((f) => f.level === "fail") ? "FAIL" : findings.some((f) => f.level === "warn") ? "WARN" : "PASS";
    report.exitCode = report.verdict === "FAIL" ? 1 : 0;
    return report;
  };

  if (!parseHttpUrl(input)) {
    add("fail", "INPUT", `input must be an absolute http(s) URL: ${input}`);
    return finish();
  }

  const visited = new Set();
  let current = normalize(input);
  let redirects = 0;

  for (;;) {
    const hopIndex = hops.length;
    const u = new URL(current);
    if (visited.has(current)) {
      add("fail", "REDIRECT_LOOP", `redirect loop: ${current} was already visited`, hopIndex);
      break;
    }
    visited.add(current);

    const [res, tlsInfo] = await Promise.all([
      requestOnce(current, { method, timeoutMs }),
      u.protocol === "https:" && !skipTls ? inspectTls(current, { timeoutMs, now }) : Promise.resolve(null),
    ]);

    const location = typeof res.headers?.location === "string" ? res.headers.location : null;
    const hop = {
      hopIndex,
      url: current,
      status: res.status ?? null,
      location,
      locationType: location === null ? null : locationKind(location),
      durationMs: res.durationMs,
      server: res.headers?.server ?? null,
      cacheControl: res.headers?.["cache-control"] ?? null,
      contentType: res.headers?.["content-type"] ?? null,
      tls: tlsInfo,
    };
    if (res.error) hop.error = res.error;
    hops.push(hop);

    if (tlsInfo) {
      if (tlsInfo.error) add("warn", "TLS_INSPECT_ERROR", `${tlsInfo.error} on ${current}`, hopIndex);
      else {
        if (tlsInfo.daysRemaining !== null && tlsInfo.daysRemaining < 0) add("fail", "TLS_EXPIRED", `certificate for ${u.hostname} expired on ${tlsInfo.validTo}`, hopIndex);
        else if (tlsInfo.daysRemaining !== null && tlsInfo.daysRemaining < minTlsDays) add("warn", "TLS_EXPIRING", `certificate for ${u.hostname} expires in ${tlsInfo.daysRemaining} days (${tlsInfo.validTo})`, hopIndex);
        if (tlsInfo.notYetValid) add("fail", "TLS_NOT_YET_VALID", `certificate for ${u.hostname} is not valid before ${tlsInfo.validFrom}`, hopIndex);
        if (!tlsInfo.authorized) add("warn", "TLS_UNTRUSTED", `certificate for ${u.hostname} is not trusted: ${tlsInfo.authorizationError}`, hopIndex);
      }
    }

    if (res.error) {
      add("fail", "REQUEST_ERROR", `request to ${current} failed: ${res.error}`, hopIndex);
      report.finalUrl = current;
      break;
    }

    const isRedirect = REDIRECT_STATUSES.has(res.status);
    if (!isRedirect) {
      report.finalUrl = current;
      report.finalStatus = res.status;
      if (res.status >= 400) add("fail", "FINAL_STATUS", `final response is HTTP ${res.status} at ${current}`, hopIndex);
      break;
    }

    if (location === null || location.trim() === "") {
      add("fail", "MISSING_LOCATION", `HTTP ${res.status} at ${current} has no Location header`, hopIndex);
      report.finalUrl = current;
      report.finalStatus = res.status;
      break;
    }

    let next;
    try {
      next = new URL(location, current);
    } catch {
      add("fail", "BAD_LOCATION", `Location "${location}" at ${current} is not a valid URL`, hopIndex);
      report.finalUrl = current;
      report.finalStatus = res.status;
      break;
    }
    if (next.protocol !== "http:" && next.protocol !== "https:") {
      add("fail", "NON_HTTP_LOCATION", `Location "${location}" at ${current} leaves HTTP(S)`, hopIndex);
      report.finalUrl = current;
      report.finalStatus = res.status;
      break;
    }
    if (u.protocol === "https:" && next.protocol === "http:") {
      add("fail", "HTTPS_DOWNGRADE", `downgrade from ${current} to ${next.href}`, hopIndex);
    }

    redirects++;
    if (redirects >= maxHops) {
      add("fail", "MAX_HOPS", `redirect chain exceeds --max-hops ${maxHops}`, hopIndex);
      report.finalUrl = next.href;
      break;
    }
    if (visited.has(normalize(next.href))) {
      add("fail", "REDIRECT_LOOP", `redirect loop: ${next.href} was already visited`, hopIndex);
      report.finalUrl = next.href;
      break;
    }
    current = normalize(next.href);
  }

  report.redirectCount = redirects;
  if (hops.length > warnHops) add("warn", "LONG_CHAIN", `chain has ${hops.length} hops, more than --warn-hops ${warnHops}`);
  const relative = hops.filter((h) => h.locationType === "relative").length;
  const absolute = hops.filter((h) => h.locationType === "absolute").length;
  report.locationTypes = { relative, absolute };
  return finish();
}

export function formatText(r) {
  const lines = [];
  lines.push(`${TOOL} ${VERSION}`);
  lines.push(`input: ${r.input} (${r.method})`);
  lines.push("");
  lines.push("hop  status  ms       location  url");
  for (const h of r.hops) {
    const loc = h.location ? `${h.location} (${h.locationType})` : "";
    lines.push(`${String(h.hopIndex).padEnd(4)} ${String(h.status ?? "ERR").padEnd(7)} ${String(h.durationMs).padEnd(8)} ${h.url}${loc ? `  -> ${loc}` : ""}`);
    if (h.tls && !h.tls.error) {
      lines.push(`     tls ${h.tls.protocol} ${h.tls.cipher} subject=${h.tls.subject} issuer=${h.tls.issuer} validTo=${h.tls.validTo} days=${h.tls.daysRemaining} authorized=${h.tls.authorized}`);
    } else if (h.tls) {
      lines.push(`     tls ${h.tls.error}`);
    }
  }
  lines.push("");
  for (const f of r.findings) lines.push(`[${f.level.toUpperCase()}] ${f.code}: ${f.message}`);
  if (r.findings.length) lines.push("");
  lines.push(`final: ${r.finalUrl ?? "none"} status=${r.finalStatus ?? "none"} redirects=${r.redirectCount} total=${r.totalMs} ms`);
  lines.push(`verdict: ${r.verdict}`);
  return lines.join("\n");
}
