import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSitemapXml, isValidKey, normalizeHost, buildPayload, chunk } from "../lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "..", "cli.mjs");
const KEY = "a1b2c3d4e5f6";

function runCli(args) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    c.stdout.on("data", (d) => { stdout += d; });
    c.stderr.on("data", (d) => { stderr += d; });
    c.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
async function runJson(args) {
  const r = await runCli([...args, "--json"]);
  let report = null;
  try { report = JSON.parse(r.stdout); } catch { /* non json */ }
  return { ...r, report };
}

let tmp, server, base, hits, posts, postStatus;
before(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "ins-test-"));
  hits = [];
  posts = [];
  postStatus = 200;
  server = http.createServer((req, res) => {
    hits.push({ url: req.url, qa: req.headers["x-pilot-qa"] || null, method: req.method });
    const origin = "https://example.com";
    if (req.method === "POST" && req.url === "/indexnow") {
      let body = "";
      req.on("data", (d) => { body += d; });
      req.on("end", () => {
        posts.push({ body: JSON.parse(body), type: req.headers["content-type"] });
        res.writeHead(postStatus, { "content-type": "text/plain" });
        res.end(postStatus === 200 ? "OK" : "nope");
      });
      return;
    }
    const send = (status, body, type = "application/xml") => { res.writeHead(status, { "content-type": type }); res.end(body); };
    switch (req.url) {
      case "/sitemap.xml":
        return send(200, '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>' + origin + '/a?x=1&amp;y=2</loc></url><url><loc>' + origin + '/b</loc></url><url><loc>' + origin + '/b</loc></url><url><loc>http://example.com/insecure</loc></url><url><loc>' + origin + '/blog/post</loc></url></urlset>');
      case "/index.xml":
        return send(200, '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>' + base + '/sitemap.xml</loc></sitemap><sitemap><loc>' + base + '/nested-index.xml</loc></sitemap><sitemap><loc>' + base + '/missing.xml</loc></sitemap></sitemapindex>');
      case "/nested-index.xml":
        return send(200, '<sitemapindex><sitemap><loc>' + base + '/child.xml.gz</loc></sitemap><sitemap><loc>' + base + '/index.xml</loc></sitemap></sitemapindex>');
      case "/child.xml.gz":
        return send(200, gzipSync('<urlset><url><loc>' + origin + '/gz-1</loc></url><url><loc>' + origin + '/a?x=1&amp;y=2</loc></url></urlset>'), "application/gzip");
      case "/" + KEY + ".txt":
        return send(200, KEY + "\n", "text/plain");
      case "/custom/key.txt":
        return send(200, KEY, "text/plain");
      case "/wrongwrong.txt":
        return send(200, "something-else", "text/plain");
      default:
        return send(404, "not found", "text/plain");
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await rm(tmp, { recursive: true, force: true });
});

test("parseSitemapXml reads urlset entries and decodes entities", () => {
  const r = parseSitemapXml("<urlset><url><loc>https://e.com/a?x=1&amp;y=2</loc></url><url><loc><![CDATA[https://e.com/b]]></loc></url></urlset>");
  assert.equal(r.kind, "urlset");
  assert.deepEqual(r.locs, ["https://e.com/a?x=1&y=2", "https://e.com/b"]);
});

test("parseSitemapXml reads sitemapindex entries and namespaced tags", () => {
  const r = parseSitemapXml("<sm:sitemapindex><sm:sitemap><sm:loc>https://e.com/s1.xml</sm:loc></sm:sitemap></sm:sitemapindex>");
  assert.equal(r.kind, "sitemapindex");
  assert.deepEqual(r.locs, ["https://e.com/s1.xml"]);
});

test("key format and host normalization helpers", () => {
  assert.equal(isValidKey(KEY), true);
  assert.equal(isValidKey("short"), false);
  assert.equal(isValidKey("bad_key_!!"), false);
  assert.equal(isValidKey("a".repeat(129)), false);
  assert.equal(normalizeHost("https://Example.COM/path"), "example.com");
  assert.equal(normalizeHost("example.com"), "example.com");
});

test("buildPayload and chunk follow IndexNow shape and batch limits", () => {
  assert.deepEqual(buildPayload("e.com", KEY, ["https://e.com/a"]), { host: "e.com", key: KEY, urlList: ["https://e.com/a"], keyLocation: "https://e.com/" + KEY + ".txt" });
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2).map((c) => c.length), [2, 2, 1]);
});

test("extract from a local urlset file dedupes and rejects non-https", async () => {
  const f = path.join(tmp, "sitemap.xml");
  await writeFile(f, "<urlset><url><loc>https://example.com/1</loc></url><url><loc>https://example.com/1</loc></url><url><loc>http://example.com/2</loc></url><url><loc>https://example.com/3</loc></url></urlset>");
  const r = await runJson(["extract", f]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.report.urls, ["https://example.com/1", "https://example.com/3"]);
  assert.equal(r.report.duplicates, 1);
  assert.deepEqual(r.report.rejected, [{ url: "http://example.com/2", reason: "not https" }]);
});

test("extract from a local sitemapindex resolves relative child files", async () => {
  await writeFile(path.join(tmp, "child.xml"), "<urlset><url><loc>https://example.com/c1</loc></url></urlset>");
  const f = path.join(tmp, "idx.xml");
  await writeFile(f, "<sitemapindex><sitemap><loc>child.xml</loc></sitemap></sitemapindex>");
  const r = await runJson(["extract", f]);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.report.urls, ["https://example.com/c1"]);
  assert.equal(r.report.sitemaps[0].kind, "sitemapindex");
});

test("extract from a remote urlset sends X-Pilot-QA: 1", async () => {
  hits.length = 0;
  const r = await runJson(["extract", base + "/sitemap.xml"]);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.report.urls, ["https://example.com/a?x=1&y=2", "https://example.com/b", "https://example.com/blog/post"]);
  assert.ok(hits.some((h) => h.url === "/sitemap.xml" && h.qa === "1"));
});

test("extract walks nested sitemapindex files, gzip children, and cycles", async () => {
  const r = await runJson(["extract", base + "/index.xml"]);
  assert.deepEqual(r.report.urls, ["https://example.com/a?x=1&y=2", "https://example.com/b", "https://example.com/blog/post", "https://example.com/gz-1"]);
  assert.ok(r.report.sitemaps.some((s) => s.kind === "error" && /404/.test(s.error)));
  assert.equal(r.code, 1);
});

test("extract honors --limit and --filter", async () => {
  const lim = await runJson(["extract", base + "/sitemap.xml", "--limit", "1"]);
  assert.equal(lim.report.urls.length, 1);
  const fil = await runJson(["extract", base + "/sitemap.xml", "--filter", "/blog/"]);
  assert.deepEqual(fil.report.urls, ["https://example.com/blog/post"]);
  assert.equal(fil.report.filtered, 2);
});

test("extract text output lists URLs", async () => {
  const r = await runCli(["extract", base + "/sitemap.xml"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /extract OK\s+3 https URL/);
  assert.match(r.stdout, /https:\/\/example\.com\/blog\/post/);
});

test("extract of a missing local file exits 1", async () => {
  const r = await runJson(["extract", path.join(tmp, "nope.xml")]);
  assert.equal(r.code, 1);
});

test("verify-key passes when the key file matches exactly", async () => {
  const r = await runJson(["verify-key", base, "--key", KEY]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.report.status, "VERIFIED");
  assert.equal(r.report.keyLocation, base + "/" + KEY + ".txt");
});

test("verify-key accepts a full URL host and --key-location", async () => {
  const r = await runJson(["verify-key", base + "/some/page", "--key", KEY, "--key-location", base + "/custom/key.txt"]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.report.host, new URL(base).host);
});

test("verify-key fails on mismatch and missing key file", async () => {
  const mm = await runJson(["verify-key", base, "--key", "wrongwrong"]);
  assert.equal(mm.code, 1);
  assert.equal(mm.report.status, "KEY_MISMATCH");
  const miss = await runJson(["verify-key", base, "--key", "absentabsent"]);
  assert.equal(miss.code, 1);
  assert.equal(miss.report.status, "KEY_FILE_MISSING");
});

test("verify-key rejects an invalid key format with exit 1 and no fetch", async () => {
  hits.length = 0;
  const r = await runJson(["verify-key", base, "--key", "bad!"]);
  assert.equal(r.code, 1);
  assert.equal(r.report.status, "INVALID_KEY_FORMAT");
  assert.equal(hits.length, 0);
});

test("submit is a dry run by default and sends nothing", async () => {
  posts.length = 0;
  const r = await runJson(["submit", "--host", "example.com", "--key", KEY, "--url", "https://example.com/a", "--url", "https://example.com/b", "--endpoint", base + "/indexnow"]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.report.dryRun, true);
  assert.equal(posts.length, 0);
  assert.deepEqual(r.report.batches[0].payload, { host: "example.com", key: KEY, urlList: ["https://example.com/a", "https://example.com/b"], keyLocation: "https://example.com/" + KEY + ".txt" });
});

test("submit --live POSTs the IndexNow payload to the endpoint", async () => {
  posts.length = 0;
  postStatus = 200;
  const r = await runJson(["submit", "--host", "https://example.com/", "--key", KEY, "--url", "https://example.com/a,https://example.com/b", "--endpoint", base + "/indexnow", "--live"]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(posts.length, 1);
  assert.match(posts[0].type, /application\/json/);
  assert.deepEqual(posts[0].body, { host: "example.com", key: KEY, keyLocation: "https://example.com/" + KEY + ".txt", urlList: ["https://example.com/a", "https://example.com/b"] });
  assert.equal(r.report.batches[0].httpStatus, 200);
});

test("submit --live treats HTTP 202 as success and 403 as failure", async () => {
  postStatus = 202;
  const ok = await runJson(["submit", "--host", "example.com", "--key", KEY, "--url", "https://example.com/a", "--endpoint", base + "/indexnow", "--live"]);
  assert.equal(ok.code, 0);
  postStatus = 403;
  const bad = await runJson(["submit", "--host", "example.com", "--key", KEY, "--url", "https://example.com/a", "--endpoint", base + "/indexnow", "--live"]);
  assert.equal(bad.code, 1);
  assert.match(bad.report.batches[0].message, /Forbidden/);
  postStatus = 200;
});

test("submit splits into batches with --batch-size", async () => {
  posts.length = 0;
  const urls = Array.from({ length: 5 }, (_, i) => "https://example.com/p" + i);
  const r = await runJson(["submit", "--host", "example.com", "--key", KEY, ...urls.flatMap((u) => ["--url", u]), "--batch-size", "2", "--endpoint", base + "/indexnow", "--live"]);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(posts.map((p) => p.body.urlList.length), [2, 2, 1]);
});

test("submit collects URLs from --sitemap and dedupes with --url", async () => {
  const r = await runJson(["submit", "--host", "example.com", "--key", KEY, "--sitemap", base + "/sitemap.xml", "--url", "https://example.com/b"]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.report.urlCount, 3);
  assert.equal(r.report.duplicates, 1);
  assert.equal(r.report.extraction.count, 3);
});

test("submit rejects off-host and non-https URLs with exit 1", async () => {
  const r = await runJson(["submit", "--host", "example.com", "--key", KEY, "--url", "https://example.com/ok", "--url", "https://other.com/x", "--url", "http://example.com/y"]);
  assert.equal(r.code, 1);
  assert.equal(r.report.urlCount, 1);
  assert.equal(r.report.rejected.length, 2);
});

test("submit with a custom --key-location includes it in the payload", async () => {
  const r = await runJson(["submit", "--host", "example.com", "--key", KEY, "--url", "https://example.com/a", "--key-location", "https://example.com/keys/k.txt"]);
  assert.equal(r.report.batches[0].payload.keyLocation, "https://example.com/keys/k.txt");
});

test("usage errors exit 2", async () => {
  const cases = [
    [],
    ["frobnicate"],
    ["extract"],
    ["verify-key", "example.com"],
    ["submit", "--host", "example.com", "--key", KEY],
    ["submit", "--host", "example.com", "--key", "bad", "--url", "https://example.com/a"],
    ["submit", "--host", "example.com", "--key", KEY, "--url", "https://example.com/a", "--batch-size", "10001"],
    ["submit", "--host", "example.com", "--key", KEY, "--url", "https://example.com/a", "--live", "--dry-run"],
    ["extract", "x.xml", "--bogus"],
  ];
  for (const args of cases) {
    const r = await runCli(args);
    assert.equal(r.code, 2, JSON.stringify(args) + " -> " + r.code + " " + r.stderr);
  }
});

test("--help and --version exit 0", async () => {
  const h = await runCli(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /verify-key/);
  const v = await runCli(["--version"]);
  assert.equal(v.stdout.trim(), "0.9.0");
});

test("package metadata declares version 0.9.0 and zero dependencies", async () => {
  const pkg = JSON.parse(await readFile(path.resolve(HERE, "..", "package.json"), "utf8"));
  assert.equal(pkg.version, "0.9.0");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
});
