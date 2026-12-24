import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "cli.mjs");
const TREASURY = "0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

function run(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const PAGE = "<!doctype html><html><head><title>Docs Home</title><link rel=\"canonical\" href=\"https://docs.example.com/home\">" +
  "<style>.x{color:red}</style><script>window.bad=1<\/script></head><body>" +
  "<nav><a href=\"/nav\">NavLink</a></nav><header><h1>Welcome</h1></header>" +
  "<p>Read the <a href=\"guide/start\">guide</a> and <a href=\"https://other.example.org/x\">other</a>.</p>" +
  "<h2>Install</h2><pre><code class=\"language-bash\">npm test\n  echo ok</code></pre>" +
  "<ul><li>alpha</li><li>beta</li></ul><ol><li>first</li><li>second</li></ol>" +
  "<table><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody><tr><td>a</td><td>1</td></tr></tbody></table>" +
  "<noscript>enable js</noscript><footer>FooterText</footer><p>" + "word ".repeat(200) + "</p></body></html>";

const seen = [];
let server, base;

before(async () => {
  server = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    const u = req.url;
    if (u === "/page") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(PAGE); return; }
    if (u === "/md") { res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" }); res.end("# Native\n\nServed as **markdown**.\n"); return; }
    if (u === "/redir-page") { res.writeHead(302, { location: "/page" }); res.end(); return; }
    if (u === "/redir-meta") { res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" }); res.end(); return; }
    if (u === "/redir-file") { res.writeHead(301, { location: "file:///etc/passwd" }); res.end(); return; }
    if (u === "/loop") { res.writeHead(302, { location: "/loop" }); res.end(); return; }
    if (u === "/missing") { res.writeHead(404, { "content-type": "text/plain" }); res.end("nope"); return; }
    if (u === "/paid") {
      const v2 = {
        x402Version: 2, error: "Payment Required",
        resource: { url: base + "/paid", description: "Paid page", mimeType: "text/html" },
        accepts: [{ scheme: "exact", network: "eip155:8453", amount: "1000", asset: USDC, payTo: TREASURY, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }],
        extensions: { bazaar: { info: { input: { type: "http", method: "GET" }, output: { type: "text" } }, schema: { type: "object" } } },
      };
      const body = {
        x402Version: 1, error: "Payment Required",
        accepts: [{ scheme: "exact", network: "base", maxAmountRequired: "1000", resource: base + "/paid", payTo: TREASURY, asset: USDC, maxTimeoutSeconds: 300, outputSchema: { input: { type: "http", method: "GET" } } }],
        buy_url: "https://buy.stripe.com/test_public_page_markdown",
      };
      res.writeHead(402, { "content-type": "application/json", "payment-required": Buffer.from(JSON.stringify(v2)).toString("base64") });
      res.end(JSON.stringify(body));
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port;
});

after(() => new Promise((r) => server.close(r)));

for (const target of [
  "http://127.0.0.1/", "http://localhost/", "http://169.254.169.254/latest/meta-data/", "http://10.0.0.1/",
  "http://172.16.0.1/", "http://192.168.1.1/", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://[fd00::1]/",
  "http://0.0.0.0/", "file:///etc/passwd", "ftp://example.com/x",
]) {
  test("SSRF blocks " + target, async () => {
    const r = await run(["fetch", target, "--json"]);
    assert.equal(r.code, 1);
    const j = JSON.parse(r.stdout);
    assert.equal(j.ok, false);
    assert.equal(j.error, "SSRF_BLOCKED");
  });
}

test("local mock is blocked without --allow-local", async () => {
  const r = await run(["fetch", base + "/page"]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /SSRF_BLOCKED/);
});

test("redirect to private metadata IP is blocked on the redirect hop", async () => {
  const r = await run(["fetch", base + "/redir-meta", "--allow-local", "--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(j.error, "SSRF_BLOCKED");
  assert.match(j.message, /169\.254\.169\.254/);
});

test("redirect to file scheme is blocked", async () => {
  const r = await run(["fetch", base + "/redir-file", "--allow-local", "--json"]);
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.stdout).error, "SSRF_BLOCKED");
});

test("--allow-local does not open RFC 1918 or metadata addresses", async () => {
  for (const u of ["http://10.0.0.1/", "http://169.254.169.254/", "http://192.168.1.1/"]) {
    const r = await run(["fetch", u, "--allow-local", "--json"]);
    assert.equal(r.code, 1, u);
    assert.equal(JSON.parse(r.stdout).error, "SSRF_BLOCKED", u);
  }
});

test("HTML to Markdown converts structure and strips chrome", async () => {
  const r = await run(["fetch", base + "/page", "--allow-local"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const md = r.stdout;
  assert.match(md, /^# Welcome$/m);
  assert.match(md, /^## Install$/m);
  assert.match(md, /\[guide\]\(http:\/\/127\.0\.0\.1:\d+\/guide\/start\)/);
  assert.match(md, /\[other\]\(https:\/\/other\.example\.org\/x\)/);
  assert.match(md, /\`\`\`bash\nnpm test\n  echo ok\n\`\`\`/);
  assert.match(md, /^- alpha\n- beta$/m);
  assert.match(md, /^1\. first\n2\. second$/m);
  assert.match(md, /\| Name \| Value \|\n\| --- \| --- \|\n\| a \| 1 \|/);
  for (const bad of ["NavLink", "FooterText", "enable js", "window.bad", "color:red"]) assert.ok(!md.includes(bad), bad);
});

test("fetch sends X-Pilot-QA and Accept headers, and follows safe redirects", async () => {
  const r = await run(["fetch", base + "/redir-page", "--allow-local", "--json"]);
  assert.equal(r.code, 0, r.stdout);
  const j = JSON.parse(r.stdout);
  assert.equal(j.final_url, base + "/page");
  assert.deepEqual(j.redirects, [base + "/page"]);
  const hit = seen.find((s) => s.url === "/page");
  assert.equal(hit.headers["x-pilot-qa"], "1");
  assert.equal(hit.headers["accept"], "text/markdown, text/html;q=0.9, */*;q=0.1");
});

test("--json reports title, canonical URL, word count, truncation flag", async () => {
  const r = await run(["fetch", base + "/page", "--allow-local", "--json"]);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  assert.equal(j.format, "html");
  assert.equal(j.title, "Docs Home");
  assert.equal(j.canonical_url, "https://docs.example.com/home");
  assert.ok(j.word_count > 200);
  assert.equal(j.truncated, false);
  assert.equal(j.status, 200);
});

test("native text/markdown passes through unchanged", async () => {
  const r = await run(["fetch", base + "/md", "--allow-local", "--json"]);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.stdout);
  assert.equal(j.format, "markdown");
  assert.equal(j.markdown, "# Native\n\nServed as **markdown**.\n");
  assert.equal(j.title, "Native");
});

test("--max-chars truncates and flags", async () => {
  const r = await run(["fetch", base + "/page", "--allow-local", "--json", "--max-chars", "60"]);
  const j = JSON.parse(r.stdout);
  assert.equal(j.truncated, true);
  assert.ok(j.markdown.length <= 61, String(j.markdown.length));
});

test("HTTP 402 extracts x402 v2 and v1 pointer with separate card buy_url", async () => {
  const r = await run(["fetch", base + "/paid", "--allow-local", "--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(j.error, "PAYMENT_REQUIRED");
  assert.deepEqual(j.payment.x402_versions, [1, 2]);
  assert.equal(j.payment.source, "PAYMENT-REQUIRED header");
  assert.equal(j.payment.accepts.length, 2);
  for (const a of j.payment.accepts) {
    assert.equal(a.pay_to, TREASURY);
    assert.equal(a.pay_to_is_treasury, true);
    assert.equal(a.amount_atomic, "1000");
    assert.equal(a.amount_usdc, "0.001");
    assert.equal(a.asset, USDC);
  }
  assert.deepEqual(j.payment.accepts.map((a) => a.network).sort(), ["base", "eip155:8453"]);
  assert.equal(j.payment.bazaar.present, true);
  assert.equal(j.payment.buy_url, "https://buy.stripe.com/test_public_page_markdown");

  const txt = await run(["fetch", base + "/paid", "--allow-local"]);
  assert.equal(txt.code, 1);
  assert.match(txt.stdout, /payTo: 0x8904dF3DE6DFEe6a7C8cc38619d2f17806213Cee/);
  assert.match(txt.stdout, /1000 atomic \(0\.001 USDC\)/);
  assert.match(txt.stdout, /card checkout: https:\/\/buy\.stripe\.com/);
  for (const line of txt.stdout.split("\n")) assert.ok(!(/\bUSD\b/.test(line) && /\bUSDC\b/.test(line)), line);
});

test("offline convert resolves links against --base-url", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ppm-"));
  const f = join(dir, "p.html");
  await writeFile(f, PAGE);
  const r = await run(["convert", f, "--base-url", "https://docs.example.com/root/", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.title, "Docs Home");
  assert.match(j.markdown, /\[guide\]\(https:\/\/docs\.example\.com\/root\/guide\/start\)/);
  const plain = await run(["convert", f]);
  assert.equal(plain.code, 0);
  assert.match(plain.stdout, /^# Welcome/m);
  const missing = await run(["convert", join(dir, "nope.html")]);
  assert.equal(missing.code, 1);
});

test("HTTP errors, redirect loops, --help, --version, usage errors", async () => {
  const e404 = await run(["fetch", base + "/missing", "--allow-local", "--json"]);
  assert.equal(e404.code, 1);
  assert.equal(JSON.parse(e404.stdout).status, 404);
  const loop = await run(["fetch", base + "/loop", "--allow-local", "--max-redirects", "2", "--json"]);
  assert.equal(loop.code, 1);
  assert.equal(JSON.parse(loop.stdout).error, "TOO_MANY_REDIRECTS");
  const help = await run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /fetch <url>/);
  const ver = await run(["--version"]);
  assert.equal(ver.code, 0);
  assert.equal(ver.stdout.trim(), "1.0.0");
  for (const args of [["fetch"], ["fetch", "http://example.com", "--bogus"], ["fetch", "http://example.com", "--max-chars", "abc"], ["convert"], ["nope"]]) {
    const r = await run(args);
    assert.equal(r.code, 2, JSON.stringify(args) + " " + r.stderr);
  }
});
