import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { parseMarkdown, runCheck, UsageError } from "../lib.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");
const HOUR = 3600 * 1000;

function svg(label, message, extraTitle = "") {
  return '<svg xmlns="http://www.w3.org/2000/svg" width="140" height="20" role="img" aria-label="' + label + ": " + message + '"><title>' + label + ": " + message + extraTitle + "</title><text x=\"10\" y=\"14\">" + label + "</text><text x=\"90\" y=\"14\">" + message + "</text></svg>";
}

let server;
let base;
let dir;
const hits = { mcp: 0, down: 0 };

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const p = url.pathname;
    const fresh = new Date().toUTCString();
    if (p === "/badge/passing.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml", "last-modified": fresh, "x-storegate-checked-at": new Date().toISOString() });
      res.end(svg("StoreGate", "passing"));
    } else if (p === "/badge/failing.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml", "x-storegate-checked-at": new Date().toISOString() });
      res.end(svg("StoreGate", "failing"));
    } else if (p === "/badge/stale-header.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml", "x-storegate-checked-at": new Date(Date.now() - 30 * 24 * HOUR).toISOString() });
      res.end(svg("StoreGate", "passing"));
    } else if (p === "/badge/stale-lm.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml", "last-modified": new Date(Date.now() - 10 * 24 * HOUR).toUTCString() });
      res.end(svg("StoreGate", "passing"));
    } else if (p === "/badge/stale-json.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ label: "StoreGate", message: "passing", checkedAt: new Date(Date.now() - 9 * 24 * HOUR).toISOString() }));
    } else if (p === "/badge/zero.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" });
      res.end(svg("StoreGate", "0/100"));
    } else if (p === "/badge/html.svg") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body>not a badge</body></html>");
    } else if (p === "/badge/target.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" });
      res.end(svg("StoreGate", "passing"));
    } else if (p === "/badge/missing.svg" || p === "/missing-readme.md") {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    } else if (p === "/mcp") {
      hits.mcp++;
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "mock", version: "1" } } }));
      });
    } else if (p === "/auth/mcp") {
      res.writeHead(401, { "www-authenticate": 'Bearer resource_metadata="' + base + '/.well-known/oauth-protected-resource"' });
      res.end();
    } else if (p === "/down/mcp") {
      hits.down++;
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("unavailable");
    } else if (p.startsWith("/README")) {
      res.writeHead(200, { "content-type": "text/markdown" });
      res.end("# Remote\n\n![StoreGate](" + base + "/badge/passing.svg)\n");
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port;
  dir = await mkdtemp(join(tmpdir(), "mcp-badge-checker-"));

  await writeFile(join(dir, "healthy.md"), [
    "# Healthy MCP",
    "",
    "[![StoreGate](" + base + "/badge/passing.svg)](" + base + "/report)",
    "",
    "Endpoint: " + base + "/mcp",
    "",
  ].join("\n"));
  await writeFile(join(dir, "failing.md"), "# Failing\n\ntext\n\n![StoreGate status](" + base + "/badge/failing.svg)\n");
  await writeFile(join(dir, "stale.md"), [
    "# Stale",
    "",
    "![StoreGate](" + base + "/badge/stale-header.svg)",
    "",
    '<a href="' + base + '/report"><img alt="StoreGate badge" src="' + base + '/badge/stale-lm.svg"></a>',
    "",
    "![StoreGate][sg]",
    "",
    "[sg]: " + base + "/badge/stale-json.json",
    "",
  ].join("\n"));
  await writeFile(join(dir, "broken.md"), "# Broken\n\n![StoreGate](" + base + "/badge/missing.svg)\n");
  await writeFile(join(dir, "nobadges.md"), "# Plain project\n\nNo badges here, just [a link](https://example.com/docs).\n\n![logo](logo.png)\n");
  await writeFile(join(dir, "target.md"), "# Target\n\n![StoreGate](" + base + "/badge/target.svg?target=" + encodeURIComponent(base + "/mcp") + ")\n");
  await writeFile(join(dir, "target-down.md"), "# Target down\n\n![StoreGate](" + base + "/badge/target.svg?url=" + encodeURIComponent(base + "/down/mcp") + ")\n");
  await writeFile(join(dir, "endpoints.md"), "# Endpoints\n\nConnect to " + base + "/mcp or " + base + "/auth/mcp.\n\nBroken: [down](" + base + "/down/mcp)\n\nInsecure: http://mcp.example.invalid/mcp\n");
  await writeFile(join(dir, "invalid.md"), "# Invalid\n\n![StoreGate](" + base + "/badge/html.svg)\n![StoreGate](" + base + "/badge/zero.svg)\n");
});

after(async () => {
  await new Promise((r) => server.close(r));
  await rm(dir, { recursive: true, force: true });
});

function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const rules = (report) => report.findings.map((f) => f.rule);

test("parseMarkdown extracts linked, plain, HTML, and reference badges with line numbers", () => {
  const md = [
    "# Title",
    "[![StoreGate](https://storegate.example/badge/a.svg)](https://storegate.example/r)",
    "",
    "![build](https://img.shields.io/badge/build-passing-green)",
    "<img src=\"https://storegate.example/badge/b.svg\" alt=\"StoreGate\">",
    "![logo](logo.png)",
    "![StoreGate][s]",
    "[s]: https://storegate.example/badge/c.svg",
  ].join("\n");
  const { badges } = parseMarkdown(md);
  assert.deepEqual(badges.map((b) => [b.line, b.image]), [
    [2, "https://storegate.example/badge/a.svg"],
    [4, "https://img.shields.io/badge/build-passing-green"],
    [5, "https://storegate.example/badge/b.svg"],
    [7, "https://storegate.example/badge/c.svg"],
  ]);
  assert.equal(badges[0].link, "https://storegate.example/r");
});

test("lib: healthy passing badge is ok", async () => {
  const r = await runCheck({ input: join(dir, "healthy.md") });
  assert.equal(r.ok, true);
  assert.equal(r.exitCode, 0);
  assert.equal(r.summary.badges, 1);
  assert.deepEqual(r.findings, []);
  assert.match(r.badges[0].status, /StoreGate.*passing/);
});

test("lib: failing badge reports BADGE-FAIL with line number", async () => {
  const r = await runCheck({ input: join(dir, "failing.md") });
  assert.equal(r.ok, false);
  assert.deepEqual(rules(r), ["BADGE-FAIL"]);
  assert.equal(r.findings[0].line, 5);
});

test("lib: stale badges from X-StoreGate-Checked-At, Last-Modified, and JSON checkedAt", async () => {
  const r = await runCheck({ input: join(dir, "stale.md") });
  assert.deepEqual(rules(r), ["BADGE-STALE", "BADGE-STALE", "BADGE-STALE"]);
  assert.deepEqual(r.findings.map((f) => f.line), [3, 5, 7]);
  assert.deepEqual(r.badges.map((b) => b.checkedAtSource), ["header.x-storegate-checked-at", "header.last-modified", "json.checkedAt"]);
  const wide = await runCheck({ input: join(dir, "stale.md"), maxAgeHours: 24 * 60 });
  assert.equal(wide.ok, true);
});

test("lib: 404 badge reports BADGE-HTTP", async () => {
  const r = await runCheck({ input: join(dir, "broken.md") });
  assert.deepEqual(rules(r), ["BADGE-HTTP"]);
  assert.equal(r.findings[0].httpStatus, 404);
});

test("lib: invalid SVG and 0/100 score", async () => {
  const r = await runCheck({ input: join(dir, "invalid.md") });
  assert.deepEqual(rules(r), ["BADGE-SVG-INVALID", "BADGE-FAIL"]);
});

test("lib: README with no badges is healthy", async () => {
  const r = await runCheck({ input: join(dir, "nobadges.md") });
  assert.equal(r.ok, true);
  assert.equal(r.summary.badges, 0);
});

test("lib: badge target= probes endpoint, url= detects down endpoint", async () => {
  const ok = await runCheck({ input: join(dir, "target.md") });
  assert.equal(ok.ok, true);
  assert.equal(ok.summary.endpoints, 1);
  assert.equal(ok.endpoints[0].healthy, true);
  const down = await runCheck({ input: join(dir, "target-down.md") });
  assert.deepEqual(rules(down), ["ENDPOINT-DOWN"]);
});

test("lib: --probe-endpoints accepts 2xx and 401 with PRM, flags down and insecure", async () => {
  const none = await runCheck({ input: join(dir, "endpoints.md") });
  assert.equal(none.summary.endpoints, 0);
  const r = await runCheck({ input: join(dir, "endpoints.md"), probeEndpoints: true });
  assert.equal(r.summary.endpoints, 4);
  assert.deepEqual(rules(r).sort(), ["ENDPOINT-DOWN", "ENDPOINT-DOWN", "ENDPOINT-INSECURE"]);
  const healthy = r.endpoints.filter((e) => e.healthy).map((e) => e.url.replace(base, ""));
  assert.deepEqual(healthy.sort(), ["/auth/mcp", "/mcp"]);
});

test("lib: remote README URL resolves relative badges; missing README is a usage error", async () => {
  const r = await runCheck({ input: base + "/README.md" });
  assert.equal(r.ok, true);
  await assert.rejects(runCheck({ input: base + "/missing-readme.md" }), UsageError);
  await assert.rejects(runCheck({ input: join(dir, "does-not-exist.md") }), UsageError);
});

test("cli: exit 0 for healthy README and README with no badges", async () => {
  const a = await runCli(["check", join(dir, "healthy.md")]);
  assert.equal(a.code, 0, a.stdout + a.stderr);
  assert.match(a.stdout, /HEALTHY/);
  const b = await runCli(["check", join(dir, "nobadges.md")]);
  assert.equal(b.code, 0);
});

test("cli: exit 1 with --json for failing, stale, and broken badges", async () => {
  for (const [file, rule] of [["failing.md", "BADGE-FAIL"], ["stale.md", "BADGE-STALE"], ["broken.md", "BADGE-HTTP"]]) {
    const r = await runCli(["check", join(dir, file), "--json"]);
    assert.equal(r.code, 1, file);
    const j = JSON.parse(r.stdout);
    assert.equal(j.tool, "mcp-badge-checker");
    assert.equal(j.ok, false);
    assert.equal(j.exitCode, 1);
    assert.ok(j.findings.some((f) => f.rule === rule), file);
    assert.ok(j.findings.every((f) => Number.isInteger(f.line) && f.line > 0));
  }
});

test("cli: --max-age-hours and --probe-endpoints flags", async () => {
  const a = await runCli(["check", join(dir, "stale.md"), "--max-age-hours", "1000"]);
  assert.equal(a.code, 0);
  const b = await runCli(["check", join(dir, "endpoints.md"), "--probe-endpoints", "--json"]);
  assert.equal(b.code, 1);
  assert.equal(JSON.parse(b.stdout).summary.endpoints, 4);
});

test("cli: exit 2 on usage errors", async () => {
  assert.equal((await runCli([])).code, 2);
  assert.equal((await runCli(["check"])).code, 2);
  assert.equal((await runCli(["frobnicate", "x"])).code, 2);
  assert.equal((await runCli(["check", join(dir, "nope.md")])).code, 2);
  assert.equal((await runCli(["check", join(dir, "healthy.md"), "--max-age-hours", "abc"])).code, 2);
  assert.equal((await runCli(["check", join(dir, "healthy.md"), "--bogus"])).code, 2);
});

test("cli: --help and --version", async () => {
  const h = await runCli(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /mcp-badge-checker check <readme-path-or-url>/);
  assert.match(h.stdout, /Exit codes/);
  const v = await runCli(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
});
