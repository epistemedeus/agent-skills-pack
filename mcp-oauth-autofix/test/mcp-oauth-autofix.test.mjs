import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtemp, readdir, readFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "cli.mjs");

function run(args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: opts.cwd, env: process.env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const tmp = () => mkdtemp(path.join(os.tmpdir(), "mcp-oauth-autofix-"));

// Mock OAuth-protected MCP server. mode: "good" | "broken".
async function startMock(mode) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({ url: req.url, qa: req.headers["x-pilot-qa"] });
    const base = "http://127.0.0.1:" + srv.address().port;
    const p = new URL(req.url, base).pathname;
    const j = (code, body, h = {}) => {
      res.writeHead(code, { "content-type": "application/json", ...h });
      res.end(JSON.stringify(body));
    };
    if (p === "/mcp") {
      const wa = mode === "broken"
        ? 'Bearer realm="mcp"'
        : 'Bearer resource_metadata="' + base + '/.well-known/oauth-protected-resource/mcp", scope="mcp:read"';
      return j(401, { error: "unauthorized" }, { "www-authenticate": wa });
    }
    if (p === "/.well-known/oauth-protected-resource/mcp" || p === "/.well-known/oauth-protected-resource") {
      if (mode === "broken") return j(200, { resource: base + "/mcp/", authorization_servers: [base + "/"], scopes_supported: ["mcp:read"] });
      return j(200, { resource: base + "/mcp", authorization_servers: [base], scopes_supported: ["mcp:read"] });
    }
    if (p === "/.well-known/oauth-authorization-server") {
      if (mode === "broken") return j(200, { issuer: base, authorization_endpoint: base + "/authorize", token_endpoint: base + "/token", response_types_supported: ["code"], code_challenge_methods_supported: ["plain"] });
      return j(200, { issuer: base, authorization_endpoint: base + "/authorize", token_endpoint: base + "/token", registration_endpoint: base + "/register", response_types_supported: ["code"], code_challenge_methods_supported: ["S256"] });
    }
    return j(404, { error: "not found" });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { srv, seen, base: "http://127.0.0.1:" + srv.address().port, close: () => new Promise((r) => srv.close(r)) };
}

async function generateAll(extra = []) {
  const dir = await tmp();
  const out = path.join(dir, "gen");
  const r = await run(["generate", "--resource", "https://api.example.com/mcp", "--issuer", "https://auth.example.com/", "--framework", "all", "--out-dir", out, ...extra]);
  return { r, out, dir };
}

test("generate --framework all writes PRM, AS, challenge, FastMCP, Express, and Cloudflare Worker files", async () => {
  const { r, out } = await generateAll();
  assert.equal(r.code, 0, r.stderr);
  const files = (await readdir(out)).sort();
  assert.deepEqual(files, [
    "cloudflare-worker-oauth.mjs",
    "express-oauth-patch.mjs",
    "fastmcp_oauth_patch.py",
    "oauth-authorization-server.json",
    "oauth-protected-resource.json",
    "www-authenticate.txt",
  ]);
});

test("generate with a single framework writes only that patch", async () => {
  const dir = await tmp();
  const out = path.join(dir, "one");
  const r = await run(["generate", "--resource", "https://api.example.com/mcp", "--issuer", "https://auth.example.com", "--framework", "express", "--out-dir", out]);
  assert.equal(r.code, 0, r.stderr);
  const files = (await readdir(out)).sort();
  assert.deepEqual(files, ["express-oauth-patch.mjs", "oauth-authorization-server.json", "oauth-protected-resource.json", "www-authenticate.txt"]);
});

test("generated PRM and AS JSON satisfy RFC 9728 and RFC 8414 with exact identifiers and zero trailing-slash drift", async () => {
  const { out } = await generateAll();
  const prm = JSON.parse(await readFile(path.join(out, "oauth-protected-resource.json"), "utf8"));
  const as = JSON.parse(await readFile(path.join(out, "oauth-authorization-server.json"), "utf8"));
  assert.equal(prm.resource, "https://api.example.com/mcp");
  assert.deepEqual(prm.authorization_servers, ["https://auth.example.com"]);
  assert.deepEqual(prm.bearer_methods_supported, ["header"]);
  assert.deepEqual(prm.scopes_supported, ["mcp:read", "mcp:write"]);
  assert.equal(as.issuer, "https://auth.example.com");
  assert.equal(prm.authorization_servers[0], as.issuer);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  assert.equal(as.registration_endpoint, "https://auth.example.com/register");
  assert.ok(as.grant_types_supported.includes("authorization_code"));
  assert.deepEqual(as.response_types_supported, ["code"]);
  assert.equal(as.authorization_endpoint, "https://auth.example.com/authorize");
  assert.equal(as.token_endpoint, "https://auth.example.com/token");
  const wa = await readFile(path.join(out, "www-authenticate.txt"), "utf8");
  assert.equal(wa.trim(), 'WWW-Authenticate: Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/mcp", scope="mcp:read mcp:write"');
});

test("trailing slash on a resource path is preserved exactly, and origin slash is dropped", async () => {
  const r = await run(["generate", "--resource", "https://API.example.com/mcp/", "--issuer", "https://auth.example.com/", "--scopes", "tools:read,tools:write", "--dcr-endpoint", "https://auth.example.com/oauth/register", "--dry-run", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.equal(o.prm.resource, "https://api.example.com/mcp/");
  assert.equal(o.prm_url, "https://api.example.com/.well-known/oauth-protected-resource/mcp/");
  assert.equal(o.authorization_server.issuer, "https://auth.example.com");
  assert.equal(o.authorization_server.registration_endpoint, "https://auth.example.com/oauth/register");
  assert.deepEqual(o.prm.scopes_supported, ["tools:read", "tools:write"]);
  const root = JSON.parse((await run(["generate", "--resource", "https://api.example.com/", "--issuer", "https://auth.example.com", "--dry-run", "--json"])).stdout);
  assert.equal(root.prm.resource, "https://api.example.com");
  assert.equal(root.prm_url, "https://api.example.com/.well-known/oauth-protected-resource");
});

test("generate --dry-run writes nothing even with --out-dir", async () => {
  const dir = await tmp();
  const out = path.join(dir, "never");
  const r = await run(["generate", "--resource", "https://api.example.com/mcp", "--issuer", "https://auth.example.com", "--framework", "all", "--out-dir", out, "--dry-run"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(existsSync(out), false);
  assert.match(r.stdout, /===== fastmcp_oauth_patch\.py =====/);
  assert.match(r.stdout, /===== cloudflare-worker-oauth\.mjs =====/);
  const cwd = await tmp();
  const r2 = await run(["generate", "--resource", "https://api.example.com/mcp", "--issuer", "https://auth.example.com", "--dry-run"], { cwd });
  assert.equal(r2.code, 0);
  assert.deepEqual(await readdir(cwd), []);
});

test("generated Express patch imports cleanly and serves metadata plus the exact 401 challenge", async () => {
  const { out } = await generateAll();
  const m = await import(pathToFileURL(path.join(out, "express-oauth-patch.mjs")).href);
  assert.equal(m.wwwAuthenticate(), 'Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/mcp", scope="mcp:read mcp:write"');
  const mkRes = () => {
    const res = { headers: {}, statusCode: 200, body: "" };
    res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
    res.end = (b) => { res.body = b ?? ""; res.done = true; };
    return res;
  };
  let res = mkRes();
  let nexted = false;
  m.oauthMetadataMiddleware({ method: "GET", url: "/.well-known/oauth-protected-resource/mcp" }, res, () => { nexted = true; });
  assert.equal(nexted, false);
  assert.equal(JSON.parse(res.body).resource, "https://api.example.com/mcp");
  res = mkRes();
  m.oauthMetadataMiddleware({ method: "GET", url: "/.well-known/oauth-authorization-server" }, res, () => {});
  assert.deepEqual(JSON.parse(res.body).code_challenge_methods_supported, ["S256"]);
  res = mkRes();
  m.requireBearerAuth({ headers: {} }, res, () => { throw new Error("should not call next"); });
  assert.equal(res.statusCode, 401);
  assert.equal(res.headers["www-authenticate"], m.wwwAuthenticate());
  let passed = false;
  m.requireBearerAuth({ headers: { authorization: "Bearer abc" } }, mkRes(), () => { passed = true; });
  assert.equal(passed, true);
  const mounted = [];
  m.mountOAuthMetadata({ use: (fn) => mounted.push(fn) });
  assert.equal(mounted[0], m.oauthMetadataMiddleware);
});

test("generated Cloudflare Worker serves PRM, AS metadata, and the 401 WWW-Authenticate challenge in process", async () => {
  const { out } = await generateAll();
  const m = await import(pathToFileURL(path.join(out, "cloudflare-worker-oauth.mjs")).href);
  const get = (p, init) => m.default.fetch(new Request("https://api.example.com" + p, init));
  for (const p of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
    const r = await get(p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get("content-type"), /application\/json/);
    assert.equal((await r.json()).resource, "https://api.example.com/mcp");
  }
  for (const p of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
    const r = await get(p);
    assert.equal(r.status, 200, p);
    const as = await r.json();
    assert.equal(as.issuer, "https://auth.example.com");
    assert.ok(as.registration_endpoint);
  }
  const unauth = await get("/mcp");
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get("www-authenticate"), 'Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/mcp", scope="mcp:read mcp:write"');

  // Wrapped handler that returns a bare 401 gets the challenge added.
  const wrapped = m.withOAuth({ fetch: async () => new Response("nope", { status: 401 }) }, { requireBearer: false });
  const bare = await wrapped.fetch(new Request("https://api.example.com/mcp"));
  assert.equal(bare.status, 401);
  assert.match(bare.headers.get("www-authenticate"), /^Bearer resource_metadata="https:\/\/api\.example\.com\/\.well-known\/oauth-protected-resource\/mcp"/);
  const okWrapped = m.withOAuth(async () => new Response("hello"));
  const ok = await okWrapped.fetch(new Request("https://api.example.com/mcp", { headers: { authorization: "Bearer t" } }));
  assert.equal(await ok.text(), "hello");
});

test("generated FastMCP Python patch passes python3 -m py_compile and embeds the metadata", async () => {
  const { out } = await generateAll();
  const py = path.join(out, "fastmcp_oauth_patch.py");
  execFileSync("python3", ["-m", "py_compile", py]);
  const check = execFileSync("python3", ["-c", [
    "import ast, json, sys",
    "src = open(sys.argv[1]).read()",
    "tree = ast.parse(src)",
    "vals = {}",
    "for n in tree.body:",
    "    if isinstance(n, ast.Assign) and isinstance(n.targets[0], ast.Name):",
    "        v = n.value",
    "        if isinstance(v, ast.Call) and getattr(v.func, 'attr', '') == 'loads':",
    "            vals[n.targets[0].id] = json.loads(ast.literal_eval(v.args[0]))",
    "print(json.dumps(vals))",
  ].join("\n"), py], { encoding: "utf8" });
  const vals = JSON.parse(check);
  assert.equal(vals.PROTECTED_RESOURCE_METADATA.resource, "https://api.example.com/mcp");
  assert.equal(vals.AUTHORIZATION_SERVER_METADATA.issuer, "https://auth.example.com");
  const src = await readFile(py, "utf8");
  assert.match(src, /def install_oauth\(app\)/);
  assert.match(src, /class BearerChallengeMiddleware/);
  assert.ok(!existsSync(path.join(out, "__pycache__", "missing")));
});

test("diagnose against a broken mock detects missing resource_metadata, trailing-slash drift, missing S256, and missing DCR, and returns the exact fix", async () => {
  const mock = await startMock("broken");
  try {
    const r = await run(["diagnose", mock.base + "/mcp", "--json"]);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const o = JSON.parse(r.stdout);
    assert.equal(o.ok, false);
    const ids = o.issues.map((i) => i.id);
    for (const id of ["PRM-002", "PRM-005", "AS-002", "AS-003", "DCR-001"]) assert.ok(ids.includes(id), "missing " + id + " in " + ids);
    assert.match(o.issues.find((i) => i.id === "PRM-005").message, /trailing-slash/);
    assert.equal(o.fix.prm.resource, mock.base + "/mcp");
    assert.deepEqual(o.fix.prm.authorization_servers, [mock.base]);
    assert.equal(o.fix.authorization_server.issuer, mock.base);
    assert.deepEqual(o.fix.authorization_server.code_challenge_methods_supported, ["S256"]);
    assert.equal(o.fix.authorization_server.registration_endpoint, mock.base + "/register");
    assert.equal(o.fix.www_authenticate, 'Bearer resource_metadata="' + mock.base + '/.well-known/oauth-protected-resource/mcp", scope="mcp:read"');
    for (const f of ["oauth-protected-resource.json", "oauth-authorization-server.json", "fastmcp_oauth_patch.py", "express-oauth-patch.mjs", "cloudflare-worker-oauth.mjs"]) {
      assert.ok(o.fix.files[f], "fix file " + f);
    }
    assert.ok(mock.seen.length >= 3);
    assert.ok(mock.seen.every((s) => s.qa === "1"), "every probe sends X-Pilot-QA: 1");
  } finally {
    await mock.close();
  }
});

test("diagnose text output prints issues and the fix, and --framework limits the patch, and --out-dir writes it", async () => {
  const mock = await startMock("broken");
  try {
    const dir = await tmp();
    const out = path.join(dir, "fix");
    const r = await run(["diagnose", mock.base + "/mcp", "--framework", "cloudflare-worker", "--out-dir", out]);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /AS-003/);
    assert.match(r.stdout, /DCR-001/);
    assert.match(r.stdout, /===== cloudflare-worker-oauth\.mjs =====/);
    const files = (await readdir(out)).sort();
    assert.deepEqual(files, ["cloudflare-worker-oauth.mjs", "oauth-authorization-server.json", "oauth-protected-resource.json", "www-authenticate.txt"]);
  } finally {
    await mock.close();
  }
});

test("diagnose accepts a PRM URL as input", async () => {
  const mock = await startMock("broken");
  try {
    const r = await run(["diagnose", mock.base + "/.well-known/oauth-protected-resource/mcp", "--json"]);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const o = JSON.parse(r.stdout);
    assert.equal(o.fix.resource, mock.base + "/mcp");
    assert.ok(o.issues.some((i) => i.id === "AS-003"));
  } finally {
    await mock.close();
  }
});

test("diagnose against a compliant mock server exits 0", async () => {
  const mock = await startMock("good");
  try {
    const r = await run(["diagnose", mock.base + "/mcp", "--json"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const o = JSON.parse(r.stdout);
    assert.equal(o.ok, true);
    assert.deepEqual(o.issues, []);
    const t = await run(["diagnose", mock.base + "/mcp"]);
    assert.equal(t.code, 0);
    assert.match(t.stdout, /Result: OK/);
  } finally {
    await mock.close();
  }
});

test("--json on generate returns the documented schema", async () => {
  const r = await run(["generate", "--resource", "https://api.example.com/mcp", "--issuer", "https://auth.example.com", "--dry-run", "--json"]);
  assert.equal(r.code, 0);
  const o = JSON.parse(r.stdout);
  assert.equal(o.tool, "mcp-oauth-autofix");
  assert.equal(o.version, "1.0.0");
  assert.equal(o.command, "generate");
  assert.equal(o.exit_code, 0);
  assert.equal(o.dry_run, true);
  assert.deepEqual(o.frameworks, ["fastmcp", "express", "cloudflare-worker"]);
  assert.equal(typeof o.files["express-oauth-patch.mjs"], "string");
});

test("--help and --version exit 0", async () => {
  const h = await run(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /generate --resource/);
  assert.match(h.stdout, /diagnose <prm-or-mcp-url>/);
  assert.match(h.stdout, /Exit codes/);
  const v = await run(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
});

test("invalid URL, unknown framework, missing flags, and unreachable target exit 2", async () => {
  for (const args of [
    ["generate", "--resource", "not-a-url", "--issuer", "https://auth.example.com"],
    ["generate", "--resource", "http://api.example.com/mcp", "--issuer", "https://auth.example.com"],
    ["generate", "--resource", "https://api.example.com/mcp#frag", "--issuer", "https://auth.example.com"],
    ["generate", "--resource", "https://api.example.com/mcp"],
    ["generate", "--resource", "https://api.example.com/mcp", "--issuer", "https://auth.example.com", "--framework", "django"],
    ["generate", "--resource", "https://api.example.com/mcp", "--issuer", "https://auth.example.com", "--bogus"],
    ["diagnose", "ftp://example.com/mcp"],
    ["diagnose"],
    ["frobnicate"],
    [],
  ]) {
    const r = await run(args);
    assert.equal(r.code, 2, JSON.stringify(args) + " => " + r.code + " " + r.stderr);
  }
  const closed = http.createServer();
  await new Promise((r) => closed.listen(0, "127.0.0.1", r));
  const port = closed.address().port;
  await new Promise((r) => closed.close(r));
  const u = await run(["diagnose", "http://127.0.0.1:" + port + "/mcp", "--json", "--timeout", "3000"]);
  assert.equal(u.code, 2);
  assert.equal(JSON.parse(u.stdout).exit_code, 2);
});

test("package files contain no em dash or en dash and declare zero dependencies", async () => {
  const root = path.join(HERE, "..");
  for (const f of ["package.json", "clawhub.yaml", "SKILL.md", "README.md", "cli.mjs", "lib.mjs", "test/mcp-oauth-autofix.test.mjs"]) {
    const s = await readFile(path.join(root, f), "utf8");
    assert.ok(!/[\u2013\u2014]/.test(s), f + " contains an em or en dash");
  }
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  assert.equal(pkg.type, "module");
  assert.equal(pkg.name, "mcp-oauth-autofix");
  assert.deepEqual(pkg.dependencies ?? {}, {});
  await mkdir(path.join(await tmp(), "x"), { recursive: true });
});
