import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseWwwAuthenticate, pickBearerChallenge, prmCandidates, asCandidates } from "../lib.mjs";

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

// Local simulated MCP resource + authorization server. mutate(cfg) tweaks the clean config.
async function startServer(mutate = () => {}) {
  const cfg = {
    resourcePath: "/mcp",
    prmResource: (base) => `${base}/mcp`,
    challenge: (base) => `Bearer realm="mcp", resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="mcp:read mcp:write"`,
    prmScopes: ["mcp:read", "mcp:write"],
    asIssuer: (base) => base,
    asListEntry: (base) => base,
    pkce: ["S256"],
    registration: true,
    asScopes: ["mcp:read", "mcp:write"],
    responseTypes: ["code"],
  };
  mutate(cfg);
  const server = http.createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    const url = new URL(req.url, base);
    const json = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === cfg.resourcePath) {
      res.writeHead(401, { "www-authenticate": cfg.challenge(base), "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return json(200, {
        resource: cfg.prmResource(base),
        authorization_servers: [cfg.asListEntry(base)],
        scopes_supported: cfg.prmScopes,
        bearer_methods_supported: ["header"],
      });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      const md = {
        issuer: cfg.asIssuer(base),
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        response_types_supported: cfg.responseTypes,
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: cfg.pkce,
        scopes_supported: cfg.asScopes,
      };
      if (cfg.pkce === null) delete md.code_challenge_methods_supported;
      if (cfg.registration) md.registration_endpoint = `${base}/register`;
      return json(200, md);
    }
    if (url.pathname === "/register") {
      res.writeHead(405, { allow: "POST" });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

async function probe(mutate, extra = []) {
  const s = await startServer(mutate);
  try {
    const r = await runCli(["probe", `${s.base}/mcp`, "--json", ...extra]);
    return { ...r, report: r.stdout ? JSON.parse(r.stdout) : null, base: s.base };
  } finally {
    await s.close();
  }
}

const failed = (report) => report.checks.filter((c) => c.status === "fail").map((c) => c.id);

test("parser handles quoted, unquoted, escaped, and multi-challenge headers", () => {
  const p = parseWwwAuthenticate(String.raw`Bearer realm="mcp, prod", resource_metadata="https://a.example/.well-known/oauth-protected-resource/mcp", scope=mcp:read, error_description="say \"hi\""`);
  const b = pickBearerChallenge(p);
  assert.equal(b.params.realm, "mcp, prod");
  assert.equal(b.params.resource_metadata, "https://a.example/.well-known/oauth-protected-resource/mcp");
  assert.equal(b.params.scope, "mcp:read");
  assert.equal(b.params.error_description, 'say "hi"');
  const multi = parseWwwAuthenticate('Basic realm="x", Bearer error="invalid_token", error_description="expired"');
  assert.deepEqual(multi.map((c) => c.scheme), ["Basic", "Bearer"]);
  assert.equal(pickBearerChallenge(multi).params.error, "invalid_token");
  assert.deepEqual(parseWwwAuthenticate(null), []);
});

test("well-known candidate construction follows RFC 8615 insertion", () => {
  assert.deepEqual(prmCandidates("https://api.example.com/mcp").map((c) => c.url), [
    "https://api.example.com/.well-known/oauth-protected-resource/mcp",
    "https://api.example.com/.well-known/oauth-protected-resource",
  ]);
  assert.ok(asCandidates("https://auth.example.com/tenant").some((c) => c.url === "https://auth.example.com/tenant/.well-known/openid-configuration"));
});

test("(1) clean RFC 9728 + OAuth 2.1 + DCR setup exits 0", async () => {
  const r = await probe(() => {}, ["--expected-scopes", "mcp:read"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.report.ok, true);
  assert.deepEqual(failed(r.report), []);
  for (const id of ["PRM-001", "PRM-002", "PRM-003", "PRM-004", "PRM-005", "AS-001", "AS-002", "AS-003", "AS-004", "DCR-001", "DCR-002", "SCOPE-001", "SCOPE-002"]) {
    assert.ok(r.report.checks.some((c) => c.id === id && c.status === "pass"), `${id} should pass`);
  }
  const text = await (async () => {
    const s = await startServer();
    try { return await runCli(["probe", `${s.base}/mcp`]); } finally { await s.close(); }
  })();
  assert.equal(text.code, 0);
  assert.match(text.stdout, /result: PASS/);
});

test("(2) trailing-slash mismatch in PRM resource and AS issuer exits 1 with PRM-005 and AS-002", async () => {
  const r = await probe((cfg) => {
    cfg.prmResource = (base) => `${base}/mcp/`;
    cfg.asIssuer = (base) => `${base}/`;
  });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.deepEqual(failed(r.report).sort(), ["AS-002", "PRM-005"]);
  const p5 = r.report.checks.find((c) => c.id === "PRM-005");
  const a2 = r.report.checks.find((c) => c.id === "AS-002");
  assert.match(p5.message, /trailing-slash mismatch/);
  assert.equal(p5.details.mismatch, "trailing-slash");
  assert.ok(p5.remediation.length > 0);
  assert.match(a2.message, /trailing-slash issuer drift/);
  assert.equal(a2.details.mismatch, "trailing-slash");
});

test("(3) missing S256 PKCE and missing registration_endpoint exits 1", async () => {
  const r = await probe((cfg) => {
    cfg.pkce = ["plain"];
    cfg.registration = false;
  });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const f = failed(r.report);
  assert.ok(f.includes("AS-003"), f.join(","));
  assert.ok(f.includes("DCR-001"), f.join(","));
  const absent = await probe((cfg) => { cfg.pkce = null; });
  assert.equal(absent.code, 1);
  assert.ok(failed(absent.report).includes("AS-003"));
});

test("(4) scope mismatch between WWW-Authenticate challenge and AS scopes_supported exits 1", async () => {
  const r = await probe((cfg) => {
    cfg.challenge = (base) => `Bearer realm=mcp, resource_metadata=${base}/.well-known/oauth-protected-resource/mcp, scope="mcp:read mcp:admin"`;
    cfg.asScopes = ["mcp:read", "mcp:write"];
    cfg.prmScopes = ["mcp:read", "mcp:write", "mcp:admin"];
  });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.deepEqual(failed(r.report), ["SCOPE-002"]);
  const s2 = r.report.checks.find((c) => c.id === "SCOPE-002");
  assert.deepEqual(s2.details.missing, ["mcp:admin"]);

  const expected = await probe(() => {}, ["--expected-scopes", "mcp:delete"]);
  assert.equal(expected.code, 1);
  assert.ok(failed(expected.report).includes("SCOPE-001"));
  assert.ok(failed(expected.report).includes("SCOPE-002"));
});

test("(5) offline fixture mode, --help, --version, and usage errors exit 2", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "prm-fixture-"));
  const base = "https://api.example.test";
  const fixture = {
    resource_url: `${base}/mcp`,
    responses: {
      [`${base}/mcp`]: {
        status: 401,
        headers: { "WWW-Authenticate": `Bearer realm="mcp", resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="mcp:read"` },
        body: { error: "unauthorized" },
      },
      [`${base}/.well-known/oauth-protected-resource/mcp`]: {
        status: 200,
        body: { resource: `${base}/mcp`, authorization_servers: ["https://auth.example.test"], scopes_supported: ["mcp:read"], bearer_methods_supported: ["header"] },
      },
      "https://auth.example.test/.well-known/oauth-authorization-server": {
        status: 200,
        body: {
          issuer: "https://auth.example.test",
          authorization_endpoint: "https://auth.example.test/authorize",
          token_endpoint: "https://auth.example.test/token",
          registration_endpoint: "https://auth.example.test/register",
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          scopes_supported: ["mcp:read"],
        },
      },
      "https://auth.example.test/register": { status: 405 },
    },
  };
  const good = path.join(dir, "clean.json");
  await writeFile(good, JSON.stringify(fixture));
  const ok = await runCli(["inspect", "--fixture", good, "--json"]);
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  const okReport = JSON.parse(ok.stdout);
  assert.equal(okReport.mode, "fixture");
  assert.equal(okReport.ok, true);

  const badFixture = structuredClone(fixture);
  badFixture.responses[`${base}/.well-known/oauth-protected-resource/mcp`].body.resource = `${base}/mcp/`;
  const bad = path.join(dir, "slash.json");
  await writeFile(bad, JSON.stringify(badFixture));
  const badRun = await runCli(["inspect", "--fixture", bad, "--json"]);
  assert.equal(badRun.code, 1);
  assert.deepEqual(failed(JSON.parse(badRun.stdout)), ["PRM-005"]);

  const help = await runCli(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /probe <resource-url>/);
  assert.match(help.stdout, /inspect --fixture/);
  const version = await runCli(["--version"]);
  assert.equal(version.code, 0);
  assert.equal(version.stdout.trim(), "1.0.0");

  for (const args of [[], ["bogus"], ["probe"], ["probe", "not-a-url"], ["inspect"], ["inspect", "--fixture", path.join(dir, "missing.json")], ["probe", `${base}/mcp`, "--timeout", "abc"], ["probe", `${base}/mcp`, "--nope"]]) {
    const r = await runCli(args);
    assert.equal(r.code, 2, `${args.join(" ")} -> ${r.code} ${r.stderr}`);
  }

  const unreachable = await runCli(["probe", "http://127.0.0.1:9/mcp", "--timeout", "2000"]);
  assert.equal(unreachable.code, 2);
});
