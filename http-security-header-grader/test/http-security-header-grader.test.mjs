import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gradeHeaders, gradeForScore, gradeRank, normalizeHeaders } from "../lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "cli.mjs");

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: process.env });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const tmp = () => mkdtemp(path.join(os.tmpdir(), "hshg-"));
async function file(name, content) {
  const dir = await tmp();
  const p = path.join(dir, name);
  await writeFile(p, typeof content === "string" ? content : JSON.stringify(content));
  return p;
}

function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, "127.0.0.1", () => resolve({ srv, url: "http://127.0.0.1:" + srv.address().port, close: () => new Promise((r) => srv.close(r)) }));
  });
}

const HARDENED = {
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "Content-Security-Policy": "default-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

const check = (r, id) => r.checks.find((c) => c.id === id);

test("hardened headers score 100 and grade A+", () => {
  const r = gradeHeaders(HARDENED);
  assert.equal(r.score, 100);
  assert.equal(r.grade, "A+");
  assert.equal(r.remediations.length, 0);
});

test("missing headers score low and grade F with remediations", () => {
  const r = gradeHeaders({});
  assert.equal(r.grade, "F");
  assert.equal(r.score, 10);
  assert.ok(r.remediations.some((m) => m.fix.startsWith("strict-transport-security:")));
  assert.ok(r.remediations.some((m) => m.fix.includes("frame-ancestors")));
});

test("grade thresholds", () => {
  assert.equal(gradeForScore(95), "A+");
  assert.equal(gradeForScore(90), "A");
  assert.equal(gradeForScore(75), "B");
  assert.equal(gradeForScore(60), "C");
  assert.equal(gradeForScore(40), "D");
  assert.equal(gradeForScore(39), "F");
  assert.ok(gradeRank("A+") > gradeRank("A") && gradeRank("C") > gradeRank("D"));
});

test("header names are case insensitive and arrays join", () => {
  const h = normalizeHeaders([["X-Frame-Options", "DENY"], ["x-frame-options", "SAMEORIGIN"], ["Server", "nginx"]]);
  assert.equal(h["x-frame-options"], "DENY, SAMEORIGIN");
  assert.equal(h.server, "nginx");
});

const withHsts = (v) => ({ ...Object.fromEntries(Object.entries(HARDENED).filter(([k]) => k.toLowerCase() !== "strict-transport-security")), "strict-transport-security": v });

test("HSTS max-age below one year or without includeSubDomains loses points", () => {
  assert.equal(check(gradeHeaders(withHsts("max-age=600")), "hsts").status, "warn");
  const noSub = check(gradeHeaders(withHsts("max-age=31536000")), "hsts");
  assert.equal(noSub.status, "warn");
  assert.equal(noSub.points, 15);
  assert.equal(check(gradeHeaders(withHsts("max-age=0")), "hsts").points, 0);
});

test("HSTS is not scored for plain HTTP targets", () => {
  const r = gradeHeaders({}, { https: false });
  assert.equal(check(r, "hsts").points, 20);
  assert.equal(r.score, 30);
});

test("CSP unsafe-inline and unsafe-eval are flagged", () => {
  const c = check(gradeHeaders({ "content-security-policy": "default-src 'self' 'unsafe-inline' 'unsafe-eval'" }), "csp");
  assert.deepEqual(c.flags, ["unsafe-inline", "unsafe-eval"]);
  assert.equal(c.status, "fail");
  const nonce = check(gradeHeaders({ "content-security-policy": "script-src 'nonce-abc' 'unsafe-inline'; object-src 'none'; base-uri 'self'" }), "csp");
  assert.deepEqual(nonce.flags, []);
});

test("CSP report-only alone gets partial credit", () => {
  const c = check(gradeHeaders({ "content-security-policy-report-only": "default-src 'self'" }), "csp");
  assert.equal(c.points, 3);
  assert.match(c.detail, /Report-Only/);
});

test("framing passes with X-Frame-Options or CSP frame-ancestors", () => {
  assert.equal(check(gradeHeaders({ "x-frame-options": "sameorigin" }), "framing").status, "pass");
  assert.equal(check(gradeHeaders({ "content-security-policy": "frame-ancestors 'self'" }), "framing").status, "pass");
  assert.equal(check(gradeHeaders({ "x-frame-options": "ALLOW-FROM https://a.example" }), "framing").status, "fail");
});

test("nosniff, referrer, COOP, and CORP checks", () => {
  assert.equal(check(gradeHeaders({ "x-content-type-options": "nosniff" }), "nosniff").status, "pass");
  assert.equal(check(gradeHeaders({ "referrer-policy": "unsafe-url" }), "referrer").status, "fail");
  assert.equal(check(gradeHeaders({ "referrer-policy": "no-referrer-when-downgrade" }), "referrer").status, "warn");
  assert.equal(check(gradeHeaders({ "cross-origin-opener-policy": "same-origin-allow-popups" }), "coop").points, 5);
  assert.equal(check(gradeHeaders({ "cross-origin-resource-policy": "cross-origin" }), "corp").status, "warn");
});

test("information leak headers reduce the score", () => {
  assert.equal(check(gradeHeaders({ server: "nginx/1.25.3", "x-powered-by": "Express" }), "info_leak").points, 0);
  assert.equal(check(gradeHeaders({ server: "cloudflare" }), "info_leak").points, 7);
  assert.equal(check(gradeHeaders({}), "info_leak").status, "pass");
});

test("offline file: plain object, wrapped headers, and raw header text", async () => {
  for (const content of [HARDENED, { url: "https://example.com", status: 200, headers: HARDENED }, Object.entries(HARDENED)]) {
    const res = await run([await file("h.json", content), "--json"]);
    assert.equal(res.code, 0);
    assert.equal(JSON.parse(res.stdout).grade, "A+");
  }
  const raw = "HTTP/1.1 200 OK\r\n" + Object.entries(HARDENED).map(([k, v]) => k + ": " + v).join("\r\n") + "\r\n";
  const res = await run([await file("h.txt", raw), "--json"]);
  assert.equal(res.code, 0);
  const out = JSON.parse(res.stdout);
  assert.equal(out.grade, "A+");
  assert.equal(out.http_status, 200);
});

test("min-grade CI gate controls the exit code", async () => {
  const partial = await file("p.json", { "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "strict-transport-security": "max-age=31536000; includeSubDomains", "content-security-policy": "default-src 'self'; object-src 'none'" });
  const base = JSON.parse((await run([partial, "--json"])).stdout);
  assert.ok(["C", "D", "B"].includes(base.grade), base.grade);
  const pass = await run([partial, "--min-grade", "F", "--json"]);
  assert.equal(pass.code, 0);
  const fail = await run([partial, "--min-grade", "A+", "--json"]);
  assert.equal(fail.code, 1);
  assert.equal(JSON.parse(fail.stdout).passed, false);
  const def = await run([await file("e.json", {}), "--json"]);
  assert.equal(def.code, 1);
  assert.equal(JSON.parse(def.stdout).min_grade, "C");
});

test("live probe sends X-Pilot-QA: 1, follows redirects, and honours HEAD", async () => {
  const seen = [];
  const mock = await listen((req, res) => {
    seen.push({ method: req.method, url: req.url, qa: req.headers["x-pilot-qa"] });
    if (req.url === "/old") { res.writeHead(301, { location: "/new" }); return res.end(); }
    res.writeHead(200, { ...HARDENED, server: "mock" });
    res.end(req.method === "HEAD" ? undefined : "hello");
  });
  try {
    const res = await run([mock.url + "/old", "--json"]);
    const out = JSON.parse(res.stdout);
    assert.equal(out.source, "url");
    assert.equal(out.final_url, mock.url + "/new");
    assert.equal(out.redirects.length, 1);
    assert.equal(seen[0].qa, "1");
    // Plain HTTP target: HSTS skipped.
    assert.equal(out.checks.find((c) => c.id === "hsts").skipped, true);
    const head = await run([mock.url + "/", "--method", "HEAD", "--json"]);
    assert.equal(head.code, 0);
    assert.equal(seen.at(-1).method, "HEAD");
    assert.equal(JSON.parse(head.stdout).grade, "A+");
  } finally {
    await mock.close();
  }
});

test("fetch errors and unreadable files exit 1", async () => {
  const closed = await listen(() => {});
  const url = closed.url;
  await closed.close();
  const res = await run([url + "/", "--json", "--timeout", "3000"]);
  assert.equal(res.code, 1);
  assert.equal(JSON.parse(res.stdout).status, "error");
  assert.equal((await run([path.join(os.tmpdir(), "hshg-does-not-exist.json")])).code, 1);
  assert.equal((await run([await file("junk.txt", "this is not headers")])).code, 1);
  assert.equal((await run(["ftp://example.com/"])).code, 1);
});

test("usage errors exit 2; help and version exit 0", async () => {
  assert.equal((await run([])).code, 2);
  assert.equal((await run(["x.json", "--min-grade", "Z"])).code, 2);
  assert.equal((await run(["x.json", "--method", "POST"])).code, 2);
  assert.equal((await run(["x.json", "--timeout", "abc"])).code, 2);
  assert.equal((await run(["x.json", "--bogus"])).code, 2);
  assert.equal((await run(["--help"])).code, 0);
  const v = await run(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "0.9.0");
});

test("text output lists grade, checks, and remediations", async () => {
  const res = await run([await file("e.json", {})]);
  assert.equal(res.code, 1);
  assert.match(res.stdout, /grade: F/);
  assert.match(res.stdout, /remediations:/);
  assert.match(res.stdout, /x-content-type-options: nosniff/);
});
