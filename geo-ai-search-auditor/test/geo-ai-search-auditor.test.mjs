// Tests for geo-ai-search-auditor. Local node:http mock sites, no external network.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeTarget, parseRobots, robotsDecision, analyzeLlms, extractJsonLd, analyzeHomepage, analyzeSitemap, AI_CRAWLERS } from "../lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "cli.mjs");
const EM = String.fromCharCode(0x2014);
const EN = String.fromCharCode(0x2013);

let servers = [];
const bases = {};
let base;
const seen = [];

const GOOD_HOME = `<!doctype html><html lang="en"><head><title>Acme Agents</title>
<meta name="description" content="Acme builds agent tools.">
<meta property="og:title" content="Acme Agents"><meta content="Agent tools by Acme" property="og:description">
<link href="https://acme.test/" rel="canonical">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization","name":"Acme"},{"@type":"WebSite","name":"Acme"}]}</script>
<script type='application/ld+json'>{"@context":"https://schema.org","@type":["SoftwareApplication","FAQPage"]}</script>
</head><body><h1>Acme Agents</h1><p>Fast, reliable agents.</p></body></html>`;

const GOOD_LLMS = `# Acme Agents

> Acme builds agent tools for developers.

## Docs

- [Quickstart](https://acme.test/quickstart): start here
- [API](https://acme.test/api): API reference

## Optional

- [Blog](https://acme.test/blog)
`;

const GOOD_ROBOTS = `User-agent: *
Allow: /

User-agent: CCBot
Disallow: /private

Sitemap: BASE/sitemap.xml
`;

const GOOD_SITEMAP = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://acme.test/</loc><lastmod>2026-12-01</lastmod></url><url><loc>https://acme.test/api</loc></url></urlset>`;

const SITES = {
  good: { "/": GOOD_HOME, "/llms.txt": GOOD_LLMS, "/llms-full.txt": "# Acme full\n\ncontent", "/robots.txt": GOOD_ROBOTS, "/sitemap.xml": GOOD_SITEMAP },
  blocked: {
    "/": GOOD_HOME, "/llms.txt": GOOD_LLMS, "/llms-full.txt": "x", "/sitemap.xml": GOOD_SITEMAP,
    "/robots.txt": "User-agent: GPTBot\nUser-agent: ClaudeBot\nDisallow: /\n\nUser-agent: *\nDisallow: /\nAllow: /public\n\nUser-agent: PerplexityBot\nDisallow:\n",
  },
  bare: { "/": "<html><head><title>Bare</title></head><body>Hello</body></html>" },
  messy: {
    "/": `<html><head><title>Messy</title><meta name="description" content="A ${EM} dash and ${EN} range"><script type="application/ld+json">{"@type": "Organization", }</script></head><body></body></html>`,
    "/llms.txt": "Just some text without structure\n",
    "/robots.txt": "<!doctype html><html><body>not found</body></html>",
  },
  redirected: { "/": GOOD_HOME, "/llms.txt": GOOD_LLMS, "/robots.txt": GOOD_ROBOTS, "/sitemap-index.xml": "<?xml version=\"1.0\"?><sitemapindex><sitemap><loc>https://x/sitemap1.xml</loc></sitemap></sitemapindex>" },
};

before(async () => {
  for (const name of Object.keys(SITES)) {
    const site = SITES[name];
    const server = http.createServer((req, res) => {
      seen.push({ site: name, url: req.url, qa: req.headers["x-pilot-qa"] });
      const path = req.url.split("?")[0];
      if (name === "redirected" && path === "/sitemap.xml") { res.writeHead(301, { location: "/sitemap-index.xml" }).end(); return; }
      if (name === "redirected" && path === "/llms-full.txt") { res.writeHead(302, { location: bases.good + "/llms-full.txt" }).end(); return; }
      const body = site[path];
      if (body == null) { res.writeHead(404, { "content-type": "text/plain" }).end("missing"); return; }
      const type = path.endsWith(".xml") ? "application/xml" : path.endsWith(".txt") && !body.startsWith("<!doctype") ? "text/plain; charset=utf-8" : "text/html; charset=utf-8";
      res.writeHead(200, { "content-type": type }).end(body.replace(/BASE/g, bases[name]));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    bases[name] = "http://127.0.0.1:" + server.address().port;
    servers.push(server);
  }
  base = bases.good;
});

after(async () => { for (const s of servers) await new Promise((r) => s.close(r)); });

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function auditSite(name, extra = []) {
  const r = await run([bases[name] + "/", "--json", ...extra]);
  return { ...r, json: JSON.parse(r.stdout) };
}

test("normalizeTarget accepts domains, host:port, and URLs", () => {
  assert.equal(normalizeTarget("example.com").origin, "https://example.com");
  assert.equal(normalizeTarget("https://Example.com/docs?a=1").origin, "https://example.com");
  assert.equal(normalizeTarget("http://127.0.0.1:8080/x").origin, "http://127.0.0.1:8080");
  assert.equal(normalizeTarget("localhost:3000").origin, "https://localhost:3000");
});

test("normalizeTarget rejects invalid targets", () => {
  for (const bad of ["", "   ", "ftp://example.com", "nodots", "bad_host.com", "http://"]) assert.throws(() => normalizeTarget(bad), /./, JSON.stringify(bad));
});

test("robots parser groups agents and records sitemaps", () => {
  const p = parseRobots("User-agent: GPTBot\nUser-agent: ClaudeBot\nDisallow: / # all\n\nUser-agent: *\nAllow: /\nSitemap: https://x/sitemap.xml\n");
  assert.equal(p.groups.length, 2);
  assert.deepEqual(p.groups[0].agents, ["gptbot", "claudebot"]);
  assert.deepEqual(p.sitemaps, ["https://x/sitemap.xml"]);
});

test("robots decisions follow longest match, Allow ties, wildcards, and empty Disallow", () => {
  assert.equal(robotsDecision([{ type: "disallow", path: "/" }]).allowed, false);
  assert.equal(robotsDecision([{ type: "disallow", path: "" }]).allowed, true);
  assert.equal(robotsDecision([{ type: "disallow", path: "/" }, { type: "allow", path: "/" }]).allowed, true);
  assert.equal(robotsDecision([{ type: "disallow", path: "/*.pdf$" }], "/a.pdf").allowed, false);
  assert.equal(robotsDecision([{ type: "disallow", path: "/priv*" }], "/private").allowed, false);
  assert.equal(robotsDecision([], "/").allowed, true);
});

test("llms.txt analysis detects H1, blockquote, H2 sections, and links", () => {
  const a = analyzeLlms({ ok: true, status: 200, text: GOOD_LLMS, contentType: "text/plain" });
  assert.equal(a.present, true);
  assert.equal(a.h1, "Acme Agents");
  assert.equal(a.hasBlockquote, true);
  assert.deepEqual(a.sections, ["Docs", "Optional"]);
  assert.equal(a.linkCount, 3);
  const html = analyzeLlms({ ok: true, status: 200, text: "<!doctype html><html></html>", contentType: "text/html" });
  assert.equal(html.present, false);
  assert.equal(html.servedAsHtml, true);
});

test("JSON-LD extraction reads @graph, arrays of types, and invalid blocks", () => {
  const j = extractJsonLd(GOOD_HOME + '<script type="application/ld+json">{bad json</script>');
  assert.equal(j.blockCount, 3);
  assert.equal(j.validCount, 2);
  assert.equal(j.invalidCount, 1);
  assert.deepEqual(j.types, ["FAQPage", "Organization", "SoftwareApplication", "WebSite"]);
  assert.equal(j.withContext, 2);
});

test("homepage analysis reads canonical, meta description, OpenGraph, and dashes", () => {
  const h = analyzeHomepage({ ok: true, status: 200, text: GOOD_HOME });
  assert.equal(h.canonical, "https://acme.test/");
  assert.equal(h.metaDescription, "Acme builds agent tools.");
  assert.equal(h.openGraph["og:description"], "Agent tools by Acme");
  assert.equal(h.lang, "en");
  assert.equal(h.dashes.total, 0);
  const d = analyzeHomepage({ ok: true, status: 200, text: "<p>a" + EM + "b" + EN + "c" + EN + "</p>" });
  assert.deepEqual(d.dashes, { em: 1, en: 2, total: 3 });
});

test("sitemap analysis distinguishes urlset, sitemapindex, and non-XML", () => {
  assert.equal(analyzeSitemap({ ok: true, status: 200, text: GOOD_SITEMAP }).locCount, 2);
  assert.equal(analyzeSitemap({ ok: true, status: 200, text: GOOD_SITEMAP }).hasLastmod, true);
  assert.equal(analyzeSitemap({ ok: true, status: 200, text: "<sitemapindex><sitemap><loc>https://a/b.xml</loc></sitemap></sitemapindex>" }).kind, "sitemapindex");
  assert.equal(analyzeSitemap({ ok: true, status: 200, text: "<html></html>" }).present, false);
});

test("well optimized site scores PASS and meets the default minimum", async () => {
  const r = await auditSite("good");
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.verdict, "PASS");
  assert.ok(r.json.score >= 90, "score " + r.json.score);
  assert.equal(r.json.minScore, 60);
  assert.equal(r.json.robots.allowedCount, 8);
  assert.equal(r.json.llmsTxt.linkCount, 3);
  assert.equal(r.json.llmsFullTxt.present, true);
  assert.deepEqual(r.json.homepage.jsonLd.types, ["FAQPage", "Organization", "SoftwareApplication", "WebSite"]);
  assert.equal(r.json.fixes.length, 0);
});

test("every probe sends the X-Pilot-QA header", async () => {
  await auditSite("good");
  const paths = ["/", "/llms.txt", "/llms-full.txt", "/robots.txt", "/sitemap.xml"];
  for (const p of paths) assert.ok(seen.some((s) => s.site === "good" && s.url === p && s.qa === "1"), p);
});

test("blocked AI crawlers are reported with prioritized robots fixes", async () => {
  const r = await auditSite("blocked");
  const c = r.json.robots.crawlers;
  assert.deepEqual(Object.keys(c), AI_CRAWLERS);
  assert.equal(c.GPTBot.status, "blocked");
  assert.equal(c.GPTBot.group, "GPTBot");
  assert.equal(c.ClaudeBot.status, "blocked");
    assert.equal(c["OAI-SearchBot"].group, "*");
  assert.equal(c.PerplexityBot.status, "allowed");
  assert.equal(c.PerplexityBot.group, "PerplexityBot");
  assert.ok(r.json.findings.some((f) => f.code === "AI_CRAWLERS_BLOCKED"));
  assert.equal(r.json.fixes[0].priority, 1);
  assert.match(r.json.fixes[0].action, /GPTBot/);
});

test("bare site warns on missing llms.txt, sitemap, and structured data", async () => {
  const r = await auditSite("bare");
  const codes = r.json.findings.map((f) => f.code);
  for (const c of ["LLMS_TXT_MISSING", "SITEMAP_MISSING", "JSONLD_MISSING", "CANONICAL_MISSING", "META_DESCRIPTION_MISSING"]) assert.ok(codes.includes(c), c);
  assert.equal(r.json.verdict, "FAIL");
  assert.equal(r.code, 1);
  const pr = r.json.fixes.map((f) => f.priority);
  assert.deepEqual(pr, [...pr].sort((a, b) => a - b));
});

test("messy site flags invalid JSON-LD, dashes, unstructured llms.txt, and HTML robots", async () => {
  const r = await auditSite("messy");
  const codes = r.json.findings.map((f) => f.code);
  assert.ok(codes.includes("JSONLD_INVALID"));
  assert.ok(codes.includes("DASHES_FOUND"));
  assert.equal(r.json.homepage.dashes.em, 1);
  assert.equal(r.json.homepage.dashes.en, 1);
  assert.ok(codes.includes("LLMS_TXT_NO_H1"));
  assert.ok(codes.includes("LLMS_TXT_NO_LINKS"));
  assert.equal(r.json.robots.present, false);
});

test("redirects are followed for sitemap and llms-full.txt, and robots Sitemap is used", async () => {
  const r = await auditSite("redirected");
  assert.equal(r.json.sitemap.present, true);
  assert.equal(r.json.sitemap.kind, "sitemapindex");
  assert.equal(r.json.llmsFullTxt.present, true);
});

test("--min-score controls the exit code", async () => {
  const strict = await auditSite("good", ["--min-score", "100"]);
  assert.equal(strict.code, strict.json.score >= 100 ? 0 : 1);
  const loose = await auditSite("bare", ["--min-score", "0"]);
  assert.equal(loose.code, 0);
  const mid = await auditSite("blocked", ["--min-score=95"]);
  assert.equal(mid.json.minScore, 95);
  assert.equal(mid.code, mid.json.score >= 95 ? 0 : 1);
});

test("unreachable host scores FAIL and exits 1", async () => {
  const r = await run(["http://127.0.0.1:9/", "--json", "--timeout", "3000"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, "FAIL");
  assert.ok(j.findings.some((f) => f.code === "HOMEPAGE_UNREACHABLE"));
});

test("text output lists crawlers, findings, and fixes", async () => {
  const r = await run([bases.bare + "/"]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /GEO score: \d+\/100/);
  assert.match(r.stdout, /Applebot-Extended\s+allowed/);
  assert.match(r.stdout, /Prioritized fixes:/);
});

test("usage errors exit 2, help and version exit 0", async () => {
  for (const args of [[], ["--json"], ["nodots"], ["a.com", "b.com"], ["a.com", "--bogus"], ["a.com", "--min-score", "101"], ["a.com", "--min-score", "-1"], ["a.com", "--timeout", "0"], ["a.com", "--timeout"], ["ftp://a.com"]]) {
    const r = await run(args);
    assert.equal(r.code, 2, JSON.stringify(args) + " -> " + r.code + " " + r.stderr);
  }
  assert.equal(JSON.parse((await run(["--json"])).stdout).exitCode, 2);
  const h = await run(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /--min-score/);
  assert.equal((await run(["--version"])).stdout.trim(), "0.9.0");
});
