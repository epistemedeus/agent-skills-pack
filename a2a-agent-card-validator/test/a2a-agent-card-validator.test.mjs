import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateCard, findDashes, loadCard, UsageError } from "../lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "..", "cli.mjs");

let tmp;
const servers = [];
const seen = [];

before(async () => { tmp = await mkdtemp(path.join(tmpdir(), "a2a-card-")); });
after(async () => {
  for (const s of servers) { s.closeAllConnections?.(); await new Promise((r) => s.close(r)); }
  await rm(tmp, { recursive: true, force: true });
});

const goodCard = (o = {}) => ({
  name: "Example Agent",
  description: "Answers questions about public datasets and returns JSON results.",
  url: "https://agent.example.com/a2a",
  version: "1.0.0",
  protocolVersion: "0.3.0",
  provider: { organization: "Example Org", url: "https://example.com" },
  capabilities: { streaming: false, pushNotifications: false },
  defaultInputModes: ["application/json", "text/plain"],
  defaultOutputModes: ["application/json"],
  skills: [
    { id: "lookup", name: "Dataset Lookup", description: "Looks up a dataset by id.", tags: ["data", "lookup"], examples: ["Look up dataset 42"] },
  ],
  ...o,
});

// routes: path -> { status, body, contentType, delayMs } or a string body
async function mockServer(routes) {
  const s = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: { ...req.headers } });
    const r = routes[req.url];
    if (!r) { res.writeHead(404, { "content-type": "text/plain" }); res.end("not found"); return; }
    const send = () => { res.writeHead(r.status ?? 200, { "content-type": r.contentType ?? "application/json" }); res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body)); };
    if (r.delayMs) setTimeout(send, r.delayMs); else send();
  });
  servers.push(s);
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return "http://127.0.0.1:" + s.address().port;
}

async function fileCard(card, name = "card.json") {
  const f = path.join(tmp, name);
  await writeFile(f, typeof card === "string" ? card : JSON.stringify(card, null, 2));
  return f;
}

function runCli(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => { stdout += d; });
    p.stderr.on("data", (d) => { stderr += d; });
    p.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
const runJson = async (args) => { const r = await runCli([...args, "--json"]); return { ...r, json: JSON.parse(r.stdout) }; };
const byId = (rep, id, status) => rep.findings.filter((f) => f.id === id && (status === undefined || f.status === status));

test("library: a complete card passes with score 100", () => {
  const r = validateCard(goodCard());
  assert.equal(r.verdict, "PASS");
  assert.equal(r.score, 100);
  assert.equal(r.card.skillCount, 1);
});

test("library: non-object card fails", () => {
  assert.equal(validateCard([]).verdict, "FAIL");
  assert.equal(validateCard("x").verdict, "FAIL");
});

test("library: findDashes reports em and en dashes with paths", () => {
  const hits = findDashes({ a: "x\u2014y", b: ["p\u2013q"], c: "ok" });
  assert.deepEqual(hits.map((h) => h.path), ["$.a", "$.b[0]"]);
});

test("cli: --help and --version exit 0", async () => {
  const h = await runCli(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /--strict/);
  const v = await runCli(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "0.9.0");
});

test("cli: usage errors exit 2", async () => {
  for (const args of [[], ["--nope", "x.json"], ["a.json", "b.json"], ["http://example.com/card.json"], ["missing-card.json"], ["x.json", "--timeout", "-5"], ["x.json", "--timeout"]]) {
    const r = await runCli(args);
    assert.equal(r.code, 2, JSON.stringify(args));
  }
  const j = await runJson([]);
  assert.equal(j.json.exitCode, 2);
  assert.equal(j.json.verdict, "ERROR");
  await assert.rejects(loadCard("nope.json"), UsageError);
});

test("cli: valid local file passes, exit 0, JSON report shape", async () => {
  const f = await fileCard(goodCard());
  const r = await runJson([f]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.verdict, "PASS");
  assert.equal(r.json.source, "file");
  assert.equal(r.json.score, 100);
  assert.equal(r.json.card.name, "Example Agent");
  assert.ok(r.json.findings.every((x) => ["pass", "warn", "fail"].includes(x.status)));
});

test("cli: text output shows verdict, score, and agent summary", async () => {
  const f = await fileCard(goodCard());
  const r = await runCli([f]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /PASS {2}score 100\/100/);
  assert.match(r.stdout, /agent: Example Agent/);
});

test("cli: domain origin reads /.well-known/agent-card.json with X-Pilot-QA: 1", async () => {
  seen.length = 0;
  const o = await mockServer({ "/.well-known/agent-card.json": { body: goodCard() } });
  const r = await runJson([o]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.requestedUrl, o + "/.well-known/agent-card.json");
  assert.equal(r.json.httpStatus, 200);
  assert.equal(seen[0].headers["x-pilot-qa"], "1");
  assert.equal(seen[0].headers.authorization, undefined);
});

test("cli: explicit card URL is fetched as given", async () => {
  const o = await mockServer({ "/cards/a.json": { body: goodCard() } });
  const r = await runJson([o + "/cards/a.json"]);
  assert.equal(r.code, 0, r.stdout);
});

test("cli: legacy /.well-known/agent.json fallback warns", async () => {
  const o = await mockServer({ "/.well-known/agent.json": { body: goodCard() } });
  const r = await runJson([o]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(byId(r.json, "card-location", "warn").length, 1);
  const s = await runJson([o, "--strict"]);
  assert.equal(s.code, 1);
});

test("cli: HTTP 404 fails with exit 1", async () => {
  const o = await mockServer({});
  const r = await runJson([o]);
  assert.equal(r.code, 1);
  assert.match(byId(r.json, "card-fetch", "fail")[0].message, /HTTP 404/);
});

test("cli: non-JSON response fails", async () => {
  const o = await mockServer({ "/.well-known/agent-card.json": { body: "<html></html>", contentType: "text/html" } });
  const r = await runJson([o]);
  assert.equal(r.code, 1);
  assert.equal(byId(r.json, "card-json", "fail").length, 1);
});

test("cli: non-JSON content type warns", async () => {
  const o = await mockServer({ "/.well-known/agent-card.json": { body: goodCard(), contentType: "text/plain" } });
  const r = await runJson([o]);
  assert.equal(r.code, 0);
  assert.equal(byId(r.json, "card-content-type", "warn").length, 1);
});

test("cli: invalid JSON file fails with exit 1", async () => {
  const f = await fileCard("{ nope", "bad.json");
  const r = await runJson([f]);
  assert.equal(r.code, 1);
  assert.equal(byId(r.json, "card-json", "fail").length, 1);
});

test("cli: timeout is honored", async () => {
  const o = await mockServer({ "/.well-known/agent-card.json": { body: goodCard(), delayMs: 1500 } });
  const r = await runJson([o, "--timeout", "300"]);
  assert.equal(r.code, 1);
  assert.match(byId(r.json, "card-fetch", "fail")[0].message, /timeout/);
});

test("cli: missing required fields fail and are named", async () => {
  const c = goodCard();
  delete c.description;
  delete c.defaultOutputModes;
  delete c.protocolVersion;
  const r = await runJson([await fileCard(c, "missing.json")]);
  assert.equal(r.code, 1);
  const m = byId(r.json, "required-fields", "fail")[0].message;
  for (const f of ["description", "defaultOutputModes", "protocolVersion"]) assert.ok(m.includes(f));
});

test("cli: http endpoint url fails, localhost http passes", async () => {
  const bad = await runJson([await fileCard(goodCard({ url: "http://agent.example.com/a2a" }), "http.json")]);
  assert.equal(bad.code, 1);
  assert.match(byId(bad.json, "endpoint-url", "fail")[0].message, /https/);
  const ok = await runJson([await fileCard(goodCard({ url: "http://localhost:8080/a2a" }), "local.json")]);
  assert.equal(ok.code, 0, ok.stdout);
  const rel = await runJson([await fileCard(goodCard({ url: "/a2a" }), "rel.json")]);
  assert.equal(rel.code, 1);
});

test("cli: protocolVersion outside 0.3.x warns, --strict fails", async () => {
  const f = await fileCard(goodCard({ protocolVersion: "0.2.5" }), "proto.json");
  const r = await runJson([f]);
  assert.equal(r.code, 0);
  assert.equal(byId(r.json, "protocol-version", "warn").length, 1);
  const s = await runJson([f, "--strict"]);
  assert.equal(s.code, 1);
  assert.equal(s.json.strict, true);
});

test("cli: capabilities must be an object with boolean flags", async () => {
  const a = await runJson([await fileCard(goodCard({ capabilities: [] }), "cap1.json")]);
  assert.equal(a.code, 1);
  const b = await runJson([await fileCard(goodCard({ capabilities: { streaming: "yes" } }), "cap2.json")]);
  assert.equal(b.code, 1);
});

test("cli: empty or non-MIME modes fail or warn", async () => {
  const a = await runJson([await fileCard(goodCard({ defaultInputModes: [] }), "m1.json")]);
  assert.equal(a.code, 1);
  const b = await runJson([await fileCard(goodCard({ defaultOutputModes: ["json"] }), "m2.json")]);
  assert.equal(b.code, 0);
  assert.equal(byId(b.json, "modes", "warn").length, 1);
});

test("cli: provider needs organization and https url", async () => {
  const a = await runJson([await fileCard(goodCard({ provider: { organization: "X" } }), "p1.json")]);
  assert.equal(a.code, 1);
  const b = await runJson([await fileCard(goodCard({ provider: { url: "https://example.com" } }), "p2.json")]);
  assert.equal(b.code, 1);
  const c = await runJson([await fileCard(goodCard({ provider: "Example" }), "p3.json")]);
  assert.equal(c.code, 1);
});

test("cli: skills missing tags fail, missing examples warn", async () => {
  const a = await runJson([await fileCard(goodCard({ skills: [{ id: "s", name: "S", description: "D", examples: ["e"] }] }), "s1.json")]);
  assert.equal(a.code, 1);
  assert.match(byId(a.json, "skill-structure", "fail")[0].message, /tags is missing/);
  const f = await fileCard(goodCard({ skills: [{ id: "s", name: "S", description: "D", tags: ["t"] }] }), "s2.json");
  const b = await runJson([f]);
  assert.equal(b.code, 0, b.stdout);
  assert.match(byId(b.json, "skill-structure", "warn")[0].message, /examples is missing/);
  const s = await runJson([f, "--strict"]);
  assert.equal(s.code, 1);
});

test("cli: duplicate skill ids and empty skills fail", async () => {
  const sk = { id: "dup", name: "S", description: "D", tags: ["t"], examples: ["e"] };
  const a = await runJson([await fileCard(goodCard({ skills: [sk, { ...sk }] }), "d1.json")]);
  assert.equal(a.code, 1);
  assert.match(byId(a.json, "skill-structure", "fail")[0].message, /duplicates/);
  const b = await runJson([await fileCard(goodCard({ skills: [] }), "d2.json")]);
  assert.equal(b.code, 1);
});

test("cli: securitySchemes are validated and security must reference declared schemes", async () => {
  const schemes = {
    bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
    key: { type: "apiKey", in: "header", name: "X-API-Key" },
    oidc: { type: "openIdConnect", openIdConnectUrl: "https://auth.example.com/.well-known/openid-configuration" },
    oauth: { type: "oauth2", flows: { clientCredentials: { tokenUrl: "https://auth.example.com/token", scopes: { read: "Read" } } } },
  };
  const ok = await runJson([await fileCard(goodCard({ securitySchemes: schemes, security: [{ bearer: [] }, { key: [] }] }), "sec1.json")]);
  assert.equal(ok.code, 0, ok.stdout);
  assert.equal(byId(ok.json, "security-scheme", "pass").length, 4);
  const undeclared = await runJson([await fileCard(goodCard({ securitySchemes: schemes, security: [{ ghost: [] }] }), "sec2.json")]);
  assert.equal(undeclared.code, 1);
  assert.match(byId(undeclared.json, "security-requirements", "fail")[0].message, /undeclared/);
  const malformed = await runJson([await fileCard(goodCard({ securitySchemes: { k: { type: "apiKey", name: "X" }, o: { type: "oauth2" }, t: { type: "weird" } }, security: [{ k: [] }] }), "sec3.json")]);
  assert.equal(malformed.code, 1);
  assert.equal(byId(malformed.json, "security-scheme", "fail").length, 3);
  const noSchemes = await runJson([await fileCard(goodCard({ security: [{ bearer: [] }] }), "sec4.json")]);
  assert.equal(noSchemes.code, 1);
});

test("cli: skill-level security referencing undeclared scheme fails", async () => {
  const c = goodCard({ securitySchemes: { bearer: { type: "http", scheme: "bearer" } }, security: [{ bearer: [] }] });
  c.skills[0].security = [{ other: [] }];
  const r = await runJson([await fileCard(c, "sksec.json")]);
  assert.equal(r.code, 1);
});

test("cli: declared but unreferenced securitySchemes warn", async () => {
  const r = await runJson([await fileCard(goodCard({ securitySchemes: { bearer: { type: "http", scheme: "bearer" } } }), "unref.json")]);
  assert.equal(r.code, 0);
  assert.equal(byId(r.json, "security-consistency", "warn").length, 1);
});

test("cli: legacy authentication inconsistent with securitySchemes warns", async () => {
  const a = await runJson([await fileCard(goodCard({ authentication: { schemes: ["Bearer"] } }), "auth1.json")]);
  assert.equal(a.code, 0);
  assert.match(byId(a.json, "authentication", "warn")[0].message, /does not declare/);
  const b = await runJson([await fileCard(goodCard({ authentication: { schemes: ["bearer"] }, securitySchemes: { bearer: { type: "http", scheme: "bearer" } }, security: [{ bearer: [] }] }), "auth2.json")]);
  assert.equal(b.code, 0, b.stdout);
  assert.match(byId(b.json, "authentication", "warn")[0].message, /duplicates/);
});

test("cli: em and en dashes in card strings warn, --strict fails", async () => {
  const c = goodCard({ description: "Fast\u2014reliable answers", skills: [{ id: "s", name: "S", description: "Pages 1\u20132", tags: ["t"], examples: ["e"] }] });
  const f = await fileCard(c, "dash.json");
  const r = await runJson([f]);
  assert.equal(r.code, 0, r.stdout);
  const d = byId(r.json, "copy-hygiene", "warn");
  assert.deepEqual(d.map((x) => x.path).sort(), ["$.description", "$.skills[0].description"]);
  const s = await runJson([f, "--strict"]);
  assert.equal(s.code, 1);
  assert.ok(s.json.findings.some((x) => x.escalatedFromWarn));
});

test("cli: signatures must carry base64url protected and signature", async () => {
  const ok = await runJson([await fileCard(goodCard({ signatures: [{ protected: "eyJhbGciOiJFUzI1NiJ9", signature: "abc_DEF-123" }] }), "sig1.json")]);
  assert.equal(ok.code, 0, ok.stdout);
  const bad = await runJson([await fileCard(goodCard({ signatures: [{ protected: "eyJ" }] }), "sig2.json")]);
  assert.equal(bad.code, 1);
});

test("cli: additionalInterfaces and preferredTransport checks", async () => {
  const ok = await runJson([await fileCard(goodCard({ preferredTransport: "JSONRPC", additionalInterfaces: [{ url: "https://agent.example.com/grpc", transport: "GRPC" }] }), "if1.json")]);
  assert.equal(ok.code, 0, ok.stdout);
  const bad = await runJson([await fileCard(goodCard({ additionalInterfaces: [{ url: "http://agent.example.com/grpc" }] }), "if2.json")]);
  assert.equal(bad.code, 1);
  const warn = await runJson([await fileCard(goodCard({ preferredTransport: "SOAP" }), "if3.json")]);
  assert.equal(warn.code, 0);
  assert.equal(byId(warn.json, "transport", "warn").length, 1);
});

test("package: metadata is v0.9.0, ESM, zero dependencies", async () => {
  const pkg = JSON.parse(await readFile(path.resolve(HERE, "..", "package.json"), "utf8"));
  assert.equal(pkg.version, "0.9.0");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.bin["a2a-agent-card-validator"], "./cli.mjs");
  assert.equal(pkg.scripts.test, "node --test");
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
});
