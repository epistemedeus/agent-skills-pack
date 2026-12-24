import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "cli.mjs");

const GOOD_LLMS = "# Example Docs\n\n> Example builds agent APIs for developers.\n\n## Guides\n\n- [Quickstart](https://example.com/quickstart)\n- [API](https://example.com/api)\n";
const GOOD_ROBOTS = "User-agent: *\nAllow: /\n\nSitemap: https://example.com/sitemap.xml\n";
const GOOD_SITEMAP = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>https://example.com/</loc></url>\n  <url><loc>https://example.com/quickstart</loc></url>\n</urlset>\n';
const GOOD_HOME = '<!doctype html><html><head><title>Example</title><script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Example","url":"https://example.com/"}</script></head><body><h1>Example</h1></body></html>';

function site(overrides = {}) {
  return { llms: GOOD_LLMS, robots: GOOD_ROBOTS, sitemap: GOOD_SITEMAP, home: GOOD_HOME, ...overrides };
}

const servers = [];
const seenHeaders = [];

async function serve(files) {
  const srv = http.createServer((req, res) => {
    seenHeaders.push({ url: req.url, qa: req.headers["x-pilot-qa"] });
    const p = new URL(req.url, "http://x").pathname;
    const map = { "/llms.txt": ["text/plain", files.llms], "/robots.txt": ["text/plain", files.robots], "/sitemap.xml": ["application/xml", files.sitemap], "/": ["text/html", files.home] };
    const hit = map[p];
    if (!hit || hit[1] === null || hit[1] === undefined) { res.writeHead(404, { "content-type": "text/plain" }); res.end("not found"); return; }
    res.writeHead(200, { "content-type": hit[0] });
    res.end(hit[1]);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  servers.push(srv);
  return "http://127.0.0.1:" + srv.address().port;
}

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function auditJson(origin, extra = []) {
  const r = await run(["audit", origin, "--json", ...extra]);
  return { ...r, report: JSON.parse(r.stdout) };
}

const tmpDirs = [];
async function fixtureDir(files) {
  const d = await mkdtemp(path.join(tmpdir(), "geo-fixture-"));
  tmpDirs.push(d);
  for (const [name, body] of Object.entries(files)) if (body !== null && body !== undefined) await writeFile(path.join(d, name), body);
  return d;
}

after(async () => {
  for (const s of servers) await new Promise((r) => s.close(r));
  for (const d of tmpDirs) await rm(d, { recursive: true, force: true });
});

test("compliant site passes with score 100, exit 0, and sends X-Pilot-QA: 1 on every request", async () => {
  const origin = await serve(site());
  seenHeaders.length = 0;
  const { code, report } = await auditJson(origin);
  assert.equal(code, 0);
  assert.equal(report.verdict, "PASS");
  assert.equal(report.score, 100);
  assert.equal(report.exitCode, 0);
  assert.deepEqual(report.failedRules, []);
  assert.equal(report.rules.length, 6);
  assert.deepEqual(report.resources.robots.sitemapDirectives, ["https://example.com/sitemap.xml"]);
  assert.equal(seenHeaders.length, 4);
  for (const h of seenHeaders) assert.equal(h.qa, "1", "missing X-Pilot-QA on " + h.url);
});

test("missing /llms.txt fails GEO-LLMS-EXIST with exit 1", async () => {
  const origin = await serve(site({ llms: null }));
  const { code, report } = await auditJson(origin);
  assert.equal(code, 1);
  assert.equal(report.verdict, "FAIL");
  assert.ok(report.failedRules.includes("GEO-LLMS-EXIST"));
  assert.equal(report.score, 60);
});

test("malformed /llms.txt missing H1, blockquote, and links fails GEO-LLMS-STRUCT", async () => {
  const origin = await serve(site({ llms: "Welcome to our site.\nJust plain text.\n" }));
  const { code, report } = await auditJson(origin);
  assert.equal(code, 1);
  assert.deepEqual(report.failedRules, ["GEO-LLMS-STRUCT"]);
  const s = report.rules.find((r) => r.id === "GEO-LLMS-STRUCT");
  assert.ok(s.details.some((d) => d.includes("H1")));
  assert.ok(s.details.some((d) => d.includes("blockquote")));
  assert.ok(s.details.some((d) => d.includes("Markdown links")));
});

test("/llms.txt containing an em dash or en dash fails GEO-LLMS-STRUCT", async () => {
  const origin = await serve(site({ llms: GOOD_LLMS.replace("agent APIs for", "agent APIs \u2014 for") + "\n- Range 1\u20132\n" }));
  const { code, report } = await auditJson(origin);
  assert.equal(code, 1);
  assert.deepEqual(report.failedRules, ["GEO-LLMS-STRUCT"]);
  assert.ok(report.rules.find((r) => r.id === "GEO-LLMS-STRUCT").details.some((d) => d.includes("dash")));
});

test("robots.txt blocking GPTBot by exact group Disallow: / fails GEO-ROBOTS-BOTS", async () => {
  const origin = await serve(site({ robots: "User-agent: *\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /\n" }));
  const { code, report } = await auditJson(origin);
  assert.equal(code, 1);
  assert.deepEqual(report.failedRules, ["GEO-ROBOTS-BOTS"]);
  const gpt = report.crawlers.find((c) => c.bot === "GPTBot");
  assert.equal(gpt.allowed, false);
  assert.equal(gpt.group, "exact");
  assert.equal(report.crawlers.find((c) => c.bot === "ClaudeBot").allowed, true);
});

test("robots.txt wildcard Disallow: / blocks ClaudeBot and every default crawler", async () => {
  const origin = await serve(site({ robots: "User-agent: *\nDisallow: /\n" }));
  const { code, report } = await auditJson(origin);
  assert.equal(code, 1);
  assert.deepEqual(report.failedRules, ["GEO-ROBOTS-BOTS"]);
  assert.equal(report.crawlers.length, 5);
  assert.ok(report.crawlers.every((c) => !c.allowed && c.group === "wildcard"));
});

test("specific Allow: / for a crawler overrides wildcard Disallow: / and passes", async () => {
  const robots = "User-agent: *\nDisallow: /\n\n" + ["GPTBot", "OAI-SearchBot", "ClaudeBot", "PerplexityBot", "Google-Extended"].map((b) => "User-agent: " + b + "\nAllow: /\n").join("\n");
  const origin = await serve(site({ robots }));
  const { code, report } = await auditJson(origin);
  assert.equal(code, 0);
  assert.equal(report.score, 100);
  assert.ok(report.crawlers.every((c) => c.allowed && c.group === "exact"));
});

test("missing robots.txt fails GEO-ROBOTS-EXIST", async () => {
  const origin = await serve(site({ robots: null }));
  const { code, report } = await auditJson(origin);
  assert.equal(code, 1);
  assert.ok(report.failedRules.includes("GEO-ROBOTS-EXIST"));
});

test("missing or empty /sitemap.xml fails GEO-SITEMAP", async () => {
  for (const sitemap of [null, "", "<html><body>not a sitemap</body></html>"]) {
    const origin = await serve(site({ sitemap }));
    const { code, report } = await auditJson(origin);
    assert.equal(code, 1);
    assert.deepEqual(report.failedRules, ["GEO-SITEMAP"]);
  }
});

test("sitemapindex with https locs passes and http locs fail GEO-SITEMAP", async () => {
  const idx = '<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://example.com/sitemap-pages.xml</loc></sitemap></sitemapindex>';
  let origin = await serve(site({ sitemap: idx }));
  let r = await auditJson(origin);
  assert.equal(r.code, 0);
  assert.equal(r.report.resources.sitemap.locCount, 1);
  origin = await serve(site({ sitemap: GOOD_SITEMAP.replace("https://example.com/quickstart", "http://example.com/quickstart") }));
  r = await auditJson(origin);
  assert.equal(r.code, 1);
  assert.deepEqual(r.report.failedRules, ["GEO-SITEMAP"]);
});

test("missing or invalid JSON-LD fails GEO-JSONLD", async () => {
  const cases = [
    "<html><head><title>No structured data</title></head><body></body></html>",
    '<html><head><script type="application/ld+json">{"@context": "https://schema.org", "@type": }</script></head></html>',
    '<html><head><script type="application/ld+json">{"name":"Example"}</script></head></html>',
  ];
  for (const home of cases) {
    const origin = await serve(site({ home }));
    const { code, report } = await auditJson(origin);
    assert.equal(code, 1);
    assert.deepEqual(report.failedRules, ["GEO-JSONLD"]);
  }
});

test("JSON-LD @graph array passes and reports its types", async () => {
  const home = '<html><head><script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization","name":"Example"},{"@type":"WebSite","url":"https://example.com/"}]}</script></head><body></body></html>';
  const origin = await serve(site({ home }));
  const { code, report } = await auditJson(origin);
  assert.equal(code, 0);
  const j = report.rules.find((r) => r.id === "GEO-JSONLD");
  assert.ok(j.details[0].includes("Organization"));
  assert.ok(j.details[0].includes("WebSite"));
});

test("local fixture directory mode passes with score 100", async () => {
  const d = await fixtureDir({ "llms.txt": GOOD_LLMS, "robots.txt": GOOD_ROBOTS, "sitemap.xml": GOOD_SITEMAP, "index.html": GOOD_HOME });
  const r = await run(["audit", d]);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes("Verdict: PASS"));
  assert.ok(r.stdout.includes("GEO score: 100/100"));
  assert.ok(r.stdout.includes("(fixture)"));
});

test("local fixture directory missing files fails with exit 1", async () => {
  const d = await fixtureDir({ "robots.txt": GOOD_ROBOTS, "index.html": GOOD_HOME });
  const { code, report } = await auditJson(d);
  assert.equal(code, 1);
  assert.ok(report.failedRules.includes("GEO-LLMS-EXIST"));
  assert.ok(report.failedRules.includes("GEO-SITEMAP"));
  assert.equal(report.mode, "fixture");
});

test("custom --bots checks only the named crawlers", async () => {
  const origin = await serve(site({ robots: "User-agent: *\nAllow: /\n\nUser-agent: CCBot\nDisallow: /\n\nUser-agent: Applebot-Extended\nDisallow: /\n" }));
  let r = await auditJson(origin);
  assert.equal(r.code, 0, "default bots ignore CCBot block");
  r = await auditJson(origin, ["--bots", "CCBot, Applebot-Extended"]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.report.bots, ["CCBot", "Applebot-Extended"]);
  assert.deepEqual(r.report.failedRules, ["GEO-ROBOTS-BOTS"]);
  r = await auditJson(origin, ["--bots", "GPTBot"]);
  assert.equal(r.code, 0);
});

test("--json prints parseable JSON and text mode prints rule lines", async () => {
  const origin = await serve(site());
  const j = await run(["audit", origin, "--json"]);
  const rep = JSON.parse(j.stdout);
  assert.equal(rep.tool, "llms-txt-geo-audit");
  assert.equal(rep.version, "1.0.0");
  for (const r of rep.rules) for (const k of ["id", "description", "weight", "status", "details"]) assert.ok(k in r);
  const txt = await run(["audit", origin]);
  assert.equal(txt.code, 0);
  assert.ok(txt.stdout.includes("PASS  GEO-LLMS-EXIST"));
  assert.ok(txt.stdout.includes("PASS  GEO-JSONLD"));
});

test("--help and --version exit 0", async () => {
  const h = await run(["--help"]);
  assert.equal(h.code, 0);
  assert.ok(h.stdout.includes("audit <origin-or-fixture-dir>"));
  assert.ok(h.stdout.includes("GEO-ROBOTS-BOTS"));
  const v = await run(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
});

test("usage errors exit 2", async () => {
  for (const args of [[], ["audit"], ["frobnicate", "https://example.com"], ["audit", "https://example.com", "--nope"], ["audit", "https://example.com", "--timeout", "abc"], ["audit", "https://example.com", "--bots", ","], ["audit", "ftp://example.com"], ["audit", "/nonexistent/dir/xyz.txt"]]) {
    const r = await run(args);
    assert.equal(r.code, 2, "expected exit 2 for " + JSON.stringify(args));
  }
  const j = await run(["audit", "--json"]);
  assert.equal(j.code, 2);
  assert.equal(JSON.parse(j.stdout).verdict, "ERROR");
});

test("unreachable origin exits 2 as a runtime error", async () => {
  const srv = http.createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  const r = await run(["audit", "http://127.0.0.1:" + port, "--json", "--timeout", "3000"]);
  assert.equal(r.code, 2);
  assert.equal(JSON.parse(r.stdout).exitCode, 2);
});
