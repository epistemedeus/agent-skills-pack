import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { locationKind, parseHttpUrl } from "../lib.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");

function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

// routes: (path, base) => { status, location, headers } ; records request headers and methods.
async function listen(server, routes, state) {
  server.on("request", (req, res) => {
    state.seen.push({ method: req.method, qa: req.headers["x-pilot-qa"], path: req.url });
    const base = state.base();
    const r = routes(req.url, base, req) ?? { status: 404 };
    res.writeHead(r.status, { server: "tracer-mock", "cache-control": "no-store", "content-type": "text/plain", ...(r.location !== undefined ? { location: r.location } : {}), ...(r.headers ?? {}) });
    res.end("ok");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return server;
}

async function startHttp(routes) {
  const state = { seen: [], base: () => `http://127.0.0.1:${server.address().port}` };
  const server = await listen(http.createServer(), routes, state);
  return { base: state.base(), seen: state.seen, close: () => new Promise((r) => server.close(r)) };
}

let certDir;
const certs = {};
function makeCert(name, args) {
  const key = path.join(certDir, `${name}.key`);
  const crt = path.join(certDir, `${name}.crt`);
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", crt, "-subj", "/CN=localhost/O=Tracer Test", ...args], { stdio: "ignore" });
  return { key, crt };
}

before(async () => {
  certDir = await mkdtemp(path.join(tmpdir(), "tracer-certs-"));
  certs.good = makeCert("good", ["-days", "90"]);
  certs.soon = makeCert("soon", ["-days", "5"]);
  certs.expired = makeCert("expired", ["-not_before", "20200101000000Z", "-not_after", "20200201000000Z"]);
});

async function startHttps(routes, which = "good") {
  const c = certs[which];
  const opts = { key: await readFile(c.key), cert: await readFile(c.crt) };
  const state = { seen: [], base: () => `https://localhost:${server.address().port}` };
  const server = await listen(https.createServer(opts), routes, state);
  return { base: state.base(), seen: state.seen, close: () => new Promise((r) => server.close(r)) };
}

const codes = (j, level) => j.findings.filter((f) => !level || f.level === level).map((f) => f.code);

test("direct 200 is PASS with one hop and recorded headers", async () => {
  const s = await startHttp(() => ({ status: 200 }));
  try {
    const r = await runCli([`${s.base}/ok`, "--json"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.verdict, "PASS");
    assert.equal(j.hops.length, 1);
    assert.equal(j.hops[0].hopIndex, 0);
    assert.equal(j.hops[0].server, "tracer-mock");
    assert.equal(j.hops[0].cacheControl, "no-store");
    assert.equal(j.hops[0].contentType, "text/plain");
    assert.equal(j.hops[0].tls, null);
    assert.equal(j.finalStatus, 200);
    assert.ok(typeof j.totalMs === "number");
    assert.ok(s.seen.every((x) => x.qa === "1"));
  } finally { await s.close(); }
});

test("relative and absolute redirects are followed and classified", async () => {
  const s = await startHttp((p, base) => {
    if (p === "/a") return { status: 301, location: "/b" };
    if (p === "/b") return { status: 302, location: `${base}/c` };
    return { status: 200 };
  });
  try {
    const r = await runCli([`${s.base}/a`, "--json"]);
    const j = JSON.parse(r.stdout);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(j.verdict, "PASS");
    assert.deepEqual(j.hops.map((h) => h.status), [301, 302, 200]);
    assert.deepEqual(j.hops.map((h) => h.locationType), ["relative", "absolute", null]);
    assert.deepEqual(j.locationTypes, { relative: 1, absolute: 1 });
    assert.equal(j.finalUrl, `${s.base}/c`);
    assert.equal(j.redirectCount, 2);
  } finally { await s.close(); }
});

test("redirect loop fails", async () => {
  const s = await startHttp((p) => (p === "/l1" ? { status: 302, location: "/l2" } : { status: 302, location: "/l1" }));
  try {
    const r = await runCli([`${s.base}/l1`, "--json"]);
    const j = JSON.parse(r.stdout);
    assert.equal(r.code, 1);
    assert.equal(j.verdict, "FAIL");
    assert.ok(codes(j, "fail").includes("REDIRECT_LOOP"));
    assert.equal(j.hops.length, 2);
  } finally { await s.close(); }
});

test("self redirect loop fails", async () => {
  const s = await startHttp(() => ({ status: 308, location: "/same" }));
  try {
    const r = await runCli([`${s.base}/same`, "--json"]);
    assert.equal(r.code, 1);
    assert.ok(codes(JSON.parse(r.stdout), "fail").includes("REDIRECT_LOOP"));
  } finally { await s.close(); }
});

test("missing Location on 3xx fails", async () => {
  const s = await startHttp(() => ({ status: 302 }));
  try {
    const r = await runCli([`${s.base}/noloc`, "--json"]);
    assert.equal(r.code, 1);
    assert.ok(codes(JSON.parse(r.stdout), "fail").includes("MISSING_LOCATION"));
  } finally { await s.close(); }
});

test("final 404 and 500 fail", async () => {
  const s = await startHttp((p) => (p === "/gone" ? { status: 301, location: "/missing" } : { status: p === "/err" ? 500 : 404 }));
  try {
    let r = await runCli([`${s.base}/gone`, "--json"]);
    assert.equal(r.code, 1);
    assert.ok(codes(JSON.parse(r.stdout), "fail").includes("FINAL_STATUS"));
    r = await runCli([`${s.base}/err`, "--json"]);
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.stdout).finalStatus, 500);
  } finally { await s.close(); }
});

test("long chain warns and exits 0", async () => {
  const s = await startHttp((p) => {
    const n = Number(p.slice(1));
    return n < 4 ? { status: 302, location: `/${n + 1}` } : { status: 200 };
  });
  try {
    const r = await runCli([`${s.base}/0`, "--json"]);
    const j = JSON.parse(r.stdout);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(j.verdict, "WARN");
    assert.equal(j.hops.length, 5);
    assert.ok(codes(j, "warn").includes("LONG_CHAIN"));
    const r2 = await runCli([`${s.base}/0`, "--warn-hops", "6", "--json"]);
    assert.equal(JSON.parse(r2.stdout).verdict, "PASS");
  } finally { await s.close(); }
});

test("max hops exceeded fails", async () => {
  const s = await startHttp((p) => ({ status: 302, location: `/${Number(p.slice(1)) + 1}` }));
  try {
    const r = await runCli([`${s.base}/0`, "--max-hops", "3", "--json"]);
    const j = JSON.parse(r.stdout);
    assert.equal(r.code, 1);
    assert.ok(codes(j, "fail").includes("MAX_HOPS"));
    assert.equal(j.hops.length, 3);
  } finally { await s.close(); }
});

test("HEAD method is sent", async () => {
  const s = await startHttp(() => ({ status: 200 }));
  try {
    const r = await runCli([`${s.base}/h`, "--method", "HEAD", "--json"]);
    assert.equal(r.code, 0);
    assert.equal(s.seen[0].method, "HEAD");
    assert.equal(JSON.parse(r.stdout).method, "HEAD");
  } finally { await s.close(); }
});

test("connection refused fails", async () => {
  const s = await startHttp(() => ({ status: 200 }));
  const base = s.base;
  await s.close();
  const r = await runCli([`${base}/x`, "--json"]);
  assert.equal(r.code, 1);
  assert.ok(codes(JSON.parse(r.stdout), "fail").includes("REQUEST_ERROR"));
});

test("HTTPS hop records TLS details", async () => {
  const s = await startHttps(() => ({ status: 200 }));
  try {
    const r = await runCli([`${s.base}/secure`, "--json"]);
    const j = JSON.parse(r.stdout);
    assert.equal(r.code, 0, r.stdout);
    const t = j.hops[0].tls;
    assert.match(t.protocol, /^TLSv1\.[23]$/);
    assert.ok(t.cipher);
    assert.match(t.subject, /CN=localhost/);
    assert.match(t.issuer, /CN=localhost/);
    assert.ok(t.validTo);
    assert.ok(t.daysRemaining > 80 && t.daysRemaining <= 90);
    assert.equal(t.authorized, false);
    assert.equal(j.verdict, "WARN");
    assert.ok(codes(j, "warn").includes("TLS_UNTRUSTED"));
  } finally { await s.close(); }
});

test("--skip-tls leaves tls null", async () => {
  const s = await startHttps(() => ({ status: 200 }));
  try {
    const r = await runCli([`${s.base}/secure`, "--skip-tls", "--json"]);
    const j = JSON.parse(r.stdout);
    assert.equal(r.code, 0);
    assert.equal(j.hops[0].tls, null);
    assert.equal(j.verdict, "PASS");
  } finally { await s.close(); }
});

test("expiring certificate warns", async () => {
  const s = await startHttps(() => ({ status: 200 }), "soon");
  try {
    const r = await runCli([`${s.base}/soon`, "--json"]);
    const j = JSON.parse(r.stdout);
    assert.equal(r.code, 0, r.stdout);
    assert.ok(codes(j, "warn").includes("TLS_EXPIRING"));
    const r2 = await runCli([`${s.base}/soon`, "--min-tls-days", "2", "--json"]);
    assert.ok(!codes(JSON.parse(r2.stdout)).includes("TLS_EXPIRING"));
  } finally { await s.close(); }
});

test("expired certificate fails", async () => {
  const s = await startHttps(() => ({ status: 200 }), "expired");
  try {
    const r = await runCli([`${s.base}/old`, "--json"]);
    const j = JSON.parse(r.stdout);
    assert.equal(r.code, 1, r.stdout);
    assert.equal(j.verdict, "FAIL");
    assert.ok(codes(j, "fail").includes("TLS_EXPIRED"));
    assert.ok(j.hops[0].tls.daysRemaining < 0);
  } finally { await s.close(); }
});

test("HTTPS to HTTP downgrade fails", async () => {
  const plain = await startHttp(() => ({ status: 200 }));
  const s = await startHttps((p) => ({ status: 301, location: `${plain.base}/insecure` }));
  try {
    const r = await runCli([`${s.base}/down`, "--json"]);
    const j = JSON.parse(r.stdout);
    assert.equal(r.code, 1, r.stdout);
    assert.ok(codes(j, "fail").includes("HTTPS_DOWNGRADE"));
    assert.equal(j.hops.length, 2);
  } finally { await s.close(); await plain.close(); }
});

test("HTTP to HTTPS upgrade is not a downgrade and inspects TLS on the https hop", async () => {
  const secure = await startHttps(() => ({ status: 200 }));
  const plain = await startHttp(() => ({ status: 301, location: `${secure.base}/up` }));
  try {
    const r = await runCli([`${plain.base}/start`, "--json"]);
    const j = JSON.parse(r.stdout);
    assert.equal(r.code, 0, r.stdout);
    assert.ok(!codes(j).includes("HTTPS_DOWNGRADE"));
    assert.equal(j.hops[0].tls, null);
    assert.ok(j.hops[1].tls && j.hops[1].tls.protocol);
  } finally { await secure.close(); await plain.close(); }
});

test("text output prints hop table and verdict", async () => {
  const s = await startHttp((p) => (p === "/t" ? { status: 302, location: "/end" } : { status: 200 }));
  try {
    const r = await runCli([`${s.base}/t`]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /hop\s+status/);
    assert.match(r.stdout, /\/end \(relative\)/);
    assert.match(r.stdout, /verdict: PASS/);
  } finally { await s.close(); }
});

test("usage errors exit 2, help and version exit 0", async () => {
  assert.equal((await runCli([])).code, 2);
  assert.equal((await runCli(["ftp://example.com"])).code, 2);
  assert.equal((await runCli(["https://a.example", "https://b.example"])).code, 2);
  assert.equal((await runCli(["https://a.example", "--method", "POST"])).code, 2);
  assert.equal((await runCli(["https://a.example", "--max-hops", "0"])).code, 2);
  assert.equal((await runCli(["https://a.example", "--timeout", "x"])).code, 2);
  assert.equal((await runCli(["https://a.example", "--nope"])).code, 2);
  const h = await runCli(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /--max-hops/);
  const v = await runCli(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "0.9.0");
});

test("unit: locationKind and parseHttpUrl", () => {
  assert.equal(locationKind("/next"), "relative");
  assert.equal(locationKind("next"), "relative");
  assert.equal(locationKind("//cdn.example/x"), "relative");
  assert.equal(locationKind("https://example.com/x"), "absolute");
  assert.equal(parseHttpUrl("https://example.com").hostname, "example.com");
  assert.equal(parseHttpUrl("file:///etc/hosts"), null);
});
