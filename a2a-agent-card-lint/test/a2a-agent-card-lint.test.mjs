import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");
const EM = "\u2014";
const EN = "\u2013";

function runCli(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => { stdout += d; });
    p.stderr.on("data", (d) => { stderr += d; });
    p.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function startServer(routes) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    const route = routes[req.url.split("?")[0]];
    if (!route) { res.writeHead(404, { "content-type": "text/plain" }); res.end("not found"); return; }
    if (route.delay) { setTimeout(() => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); }, route.delay); return; }
    res.writeHead(route.status ?? 200, { "content-type": "application/json" });
    res.end(typeof route.body === "string" ? route.body : JSON.stringify(route.body));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  return { base: "http://127.0.0.1:" + server.address().port, seen, close: () => new Promise((ok) => server.close(ok)) };
}

async function withTmp(fn) {
  const dir = await mkdtemp(join(tmpdir(), "a2a-agent-card-lint-"));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
async function cardFile(dir, card, name = "agent-card.json") {
  const p = join(dir, name);
  await writeFile(p, typeof card === "string" ? card : JSON.stringify(card, null, 2));
  return p;
}

const clean = () => ({
  protocolVersion: "0.3.0",
  name: "Store Gate Agent",
  description: "Checks MCP server submissions before store review and returns a fix list.",
  url: "https://storegate.example.com/a2a",
  preferredTransport: "JSONRPC",
  provider: { organization: "Pilot", url: "https://ein.llc" },
  documentationUrl: "https://storegate.example.com/docs",
  iconUrl: "https://storegate.example.com/icon.png",
  version: "1.0.0",
  capabilities: { streaming: true, pushNotifications: false, stateTransitionHistory: false },
  defaultInputModes: ["text/plain", "application/json"],
  defaultOutputModes: ["application/json"],
  additionalInterfaces: [{ url: "https://storegate.example.com/a2a", transport: "JSONRPC" }],
  skills: [
    { id: "scan", name: "Scan server", description: "Scans an MCP server and returns findings.", tags: ["mcp", "audit"], examples: ["Scan https://mcp.example.com/mcp"] },
    { id: "report", name: "Build report", description: "Builds a submission report.", tags: ["report"] },
  ],
});

async function lintObj(card, extra = []) {
  return withTmp(async (dir) => {
    const p = await cardFile(dir, card);
    const r = await runCli(["lint", p, "--json", ...extra]);
    let j = null;
    try { j = JSON.parse(r.stdout); } catch {}
    return { ...r, j };
  });
}
const failed = (j, id) => j.failedRules.includes(id);

test("clean A2A v0.3 card file exits 0 with PASS and all 7 rules passing", async () => {
  const { code, j } = await lintObj(clean());
  assert.equal(code, 0, JSON.stringify(j));
  assert.equal(j.verdict, "PASS");
  assert.equal(j.exitCode, 0);
  assert.equal(j.rules.length, 7);
  assert.ok(j.rules.every((r) => r.status === "pass"));
  assert.equal(j.card.skillCount, 2);
  assert.equal(j.source.kind, "file");
  const txt = await withTmp(async (dir) => runCli(["lint", await cardFile(dir, clean())]));
  assert.equal(txt.code, 0);
  assert.match(txt.stdout, /^PASS a2a-agent-card-lint 1\.0\.0/);
  assert.match(txt.stdout, /7\/7 rules passed/);
});

test("live HTTP fetch from base origin resolves /.well-known/agent-card.json and sends X-Pilot-QA: 1", async () => {
  const s = await startServer({ "/.well-known/agent-card.json": { body: clean() } });
  try {
    for (const target of [s.base, s.base + "/", s.base + "/some/path", s.base + "/.well-known/agent-card.json"]) {
      const r = await runCli(["lint", target, "--json"]);
      assert.equal(r.code, 0, target + " " + r.stdout + r.stderr);
      const j = JSON.parse(r.stdout);
      assert.equal(j.source.resolved, s.base + "/.well-known/agent-card.json");
      assert.equal(j.source.kind, "url");
    }
    assert.equal(s.seen.length, 4);
    for (const req of s.seen) {
      assert.equal(req.url, "/.well-known/agent-card.json");
      assert.equal(req.headers["x-pilot-qa"], "1");
      assert.equal(req.method, "GET");
    }
  } finally { await s.close(); }
});

test("directory target finds agent-card.json or .well-known/agent-card.json", async () => {
  await withTmp(async (dir) => {
    await mkdir(join(dir, ".well-known"));
    await cardFile(join(dir, ".well-known"), clean());
    const r = await runCli(["lint", dir, "--json"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
  });
});

test("missing required fields exits 1 with A2A-REQ", async () => {
  const c = clean();
  delete c.description;
  delete c.version;
  c.name = "";
  const { code, j } = await lintObj(c);
  assert.equal(code, 1);
  assert.equal(j.verdict, "FAIL");
  assert.ok(failed(j, "A2A-REQ"));
  const d = j.rules.find((r) => r.id === "A2A-REQ").details.join(" | ");
  assert.match(d, /description is missing/);
  assert.match(d, /version is missing/);
  assert.match(d, /name must be a non-empty string/);
  const c2 = clean();
  delete c2.skills;
  delete c2.capabilities;
  const r2 = await lintObj(c2);
  assert.equal(r2.code, 1);
  assert.ok(failed(r2.j, "A2A-REQ"));
});

test("wrong or missing protocolVersion exits 1 with A2A-PROTO", async () => {
  for (const pv of ["0.2.5", "0.1", "1.0.0", "0.30"]) {
    const { code, j } = await lintObj({ ...clean(), protocolVersion: pv });
    assert.equal(code, 1, pv);
    assert.ok(failed(j, "A2A-PROTO"), pv);
  }
  const c = clean();
  delete c.protocolVersion;
  const r = await lintObj(c);
  assert.equal(r.code, 1);
  assert.ok(failed(r.j, "A2A-PROTO"));
  const ok = await lintObj({ ...clean(), protocolVersion: "0.3" });
  assert.equal(ok.code, 0);
  const num = await lintObj({ ...clean(), protocolVersion: 0.3 });
  assert.equal(num.code, 1);
  assert.ok(failed(num.j, "A2A-PROTO"));
});

test("plain HTTP public URLs exit 1 with A2A-HTTPS, localhost http passes", async () => {
  const cases = [
    (c) => { c.url = "http://storegate.example.com/a2a"; },
    (c) => { c.provider.url = "http://ein.llc"; },
    (c) => { c.documentationUrl = "http://docs.example.com"; },
    (c) => { c.iconUrl = "ftp://cdn.example.com/icon.png"; },
    (c) => { c.additionalInterfaces[0].url = "http://alt.example.com/a2a"; },
    (c) => { c.url = "not a url"; },
  ];
  for (const [i, mut] of cases.entries()) {
    const c = clean();
    mut(c);
    const { code, j } = await lintObj(c);
    assert.equal(code, 1, "case " + i);
    assert.ok(failed(j, "A2A-HTTPS"), "case " + i);
  }
  const local = clean();
  local.url = "http://localhost:4123/a2a";
  local.additionalInterfaces = [{ url: "http://127.0.0.1:4123/a2a", transport: "JSONRPC" }];
  const r = await lintObj(local);
  assert.equal(r.code, 0, r.stdout);
});

test("non-boolean capability or non-object capabilities exits 1 with A2A-CAP", async () => {
  const c = clean();
  c.capabilities.streaming = "yes";
  c.capabilities.pushNotifications = 1;
  const { code, j } = await lintObj(c);
  assert.equal(code, 1);
  assert.ok(failed(j, "A2A-CAP"));
  assert.equal(j.rules.find((r) => r.id === "A2A-CAP").details.length, 2);
  const r2 = await lintObj({ ...clean(), capabilities: ["streaming"] });
  assert.equal(r2.code, 1);
  assert.ok(failed(r2.j, "A2A-CAP"));
  const r3 = await lintObj({ ...clean(), capabilities: {} });
  assert.equal(r3.code, 0);
});

test("invalid MIME modes exit 1 with A2A-MODES", async () => {
  for (const mut of [
    (c) => { c.defaultInputModes = ["plaintext"]; },
    (c) => { c.defaultOutputModes = []; },
    (c) => { c.defaultInputModes = "text/plain"; },
    (c) => { c.defaultOutputModes = ["application/json", 42]; },
    (c) => { c.skills[0].inputModes = ["bad mode"]; },
  ]) {
    const c = clean();
    mut(c);
    const { code, j } = await lintObj(c);
    assert.equal(code, 1);
    assert.ok(failed(j, "A2A-MODES"));
  }
});

test("duplicate, empty, or incomplete skills exit 1 with A2A-SKILLS", async () => {
  const dup = clean();
  dup.skills[1].id = "scan";
  const r1 = await lintObj(dup);
  assert.equal(r1.code, 1);
  assert.ok(failed(r1.j, "A2A-SKILLS"));
  assert.match(r1.j.rules.find((r) => r.id === "A2A-SKILLS").details.join(" "), /duplicates/);

  const r2 = await lintObj({ ...clean(), skills: [] });
  assert.equal(r2.code, 1);
  assert.ok(failed(r2.j, "A2A-SKILLS"));

  const inc = clean();
  delete inc.skills[0].description;
  inc.skills[0].id = "";
  inc.skills[1].tags = [];
  const r3 = await lintObj(inc);
  assert.equal(r3.code, 1);
  const d = r3.j.rules.find((r) => r.id === "A2A-SKILLS").details.join(" | ");
  assert.match(d, /skills\[0\]\.description/);
  assert.match(d, /skills\[0\]\.id/);
  assert.match(d, /skills\[1\]\.tags must not be empty/);
});

test("em dash or en dash in description or skill text exits 1 with A2A-HYGIENE", async () => {
  const a = clean();
  a.description = "Fast checks " + EM + " clear fixes.";
  const r1 = await lintObj(a);
  assert.equal(r1.code, 1);
  assert.ok(failed(r1.j, "A2A-HYGIENE"));
  assert.match(r1.j.rules.find((r) => r.id === "A2A-HYGIENE").details[0], /^description contains an em dash/);

  const b = clean();
  b.skills[1].name = "Build" + EN + "report";
  const r2 = await lintObj(b);
  assert.equal(r2.code, 1);
  assert.match(r2.j.rules.find((r) => r.id === "A2A-HYGIENE").details[0], /skills\[1\]\.name contains an en dash/);

  const c = clean();
  c.skills[0].examples = ["ok example", "range 1" + EN + "5"];
  const r3 = await lintObj(c);
  assert.equal(r3.code, 1);
  assert.match(r3.j.rules.find((r) => r.id === "A2A-HYGIENE").details[0], /examples\[1\]/);

  const e = clean();
  e.name = "Gate " + EM + " Agent";
  e.skills[0].description = "Scans " + EM + " reports.";
  const r4 = await lintObj(e);
  assert.equal(r4.j.rules.find((r) => r.id === "A2A-HYGIENE").details.length, 2);
});

test("--json error output and text FAIL output", async () => {
  const c = clean();
  c.url = "http://public.example.com";
  const { j } = await lintObj(c);
  for (const k of ["tool", "version", "source", "card", "verdict", "exitCode", "summary", "failedRules", "rules"]) assert.ok(k in j, k);
  assert.deepEqual(j.failedRules, ["A2A-HTTPS"]);
  assert.equal(j.summary.rulesFailed, 1);
  const txt = await withTmp(async (dir) => runCli(["lint", await cardFile(dir, c)]));
  assert.equal(txt.code, 1);
  assert.match(txt.stdout, /^FAIL/);
  assert.match(txt.stdout, /FAIL {2}A2A-HTTPS/);
});

test("--help and --version exit 0", async () => {
  const h = await runCli(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /lint <file-or-url>/);
  assert.match(h.stdout, /A2A-HYGIENE/);
  const v = await runCli(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
});

test("usage and runtime errors exit 2", async () => {
  const none = await runCli([]);
  assert.equal(none.code, 2);
  const miss = await runCli(["lint"]);
  assert.equal(miss.code, 2);
  const unk = await runCli(["frobnicate", "x.json"]);
  assert.equal(unk.code, 2);
  const flag = await runCli(["lint", "x.json", "--bogus"]);
  assert.equal(flag.code, 2);
  const to = await runCli(["lint", "x.json", "--timeout", "abc"]);
  assert.equal(to.code, 2);
  const scheme = await runCli(["lint", "ftp://example.com/card", "--json"]);
  assert.equal(scheme.code, 2);
  assert.equal(JSON.parse(scheme.stdout).verdict, "ERROR");
  await withTmp(async (dir) => {
    const missing = await runCli(["lint", join(dir, "nope.json"), "--json"]);
    assert.equal(missing.code, 2);
    const bad = await runCli(["lint", await cardFile(dir, "{not json")]);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /invalid JSON/);
  });
  const s = await startServer({ "/slow/.well-known/agent-card.json": { delay: 500 }, "/bad.json": { body: "<html>" } });
  try {
    const nf = await runCli(["lint", s.base + "/missing.json", "--json"]);
    assert.equal(nf.code, 2);
    assert.match(JSON.parse(nf.stdout).error, /HTTP 404/);
    const slow = await runCli(["lint", s.base + "/slow", "--timeout", "50"]);
    assert.equal(slow.code, 2);
    const html = await runCli(["lint", s.base + "/bad.json"]);
    assert.equal(html.code, 2);
  } finally { await s.close(); }
  const down = await runCli(["lint", "http://127.0.0.1:9/"]);
  assert.equal(down.code, 2);
});
