import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { generateKeyPairSync, sign as cryptoSign, constants } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseWwwAuthenticate, prmCandidates, asCandidates, resourceFromPrmUrl, validateJwks, decodeJwt, verifyJwt } from "../lib.mjs";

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

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
const ed = generateKeyPairSync("ed25519");
const pub = (kp, extra) => ({ ...kp.publicKey.export({ format: "jwk" }), ...extra });
const priv = (kp, extra) => ({ ...kp.privateKey.export({ format: "jwk" }), ...extra });

function b64u(obj) {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

function makeJwt(header, payload, kp = rsa) {
  const input = `${b64u(header)}.${b64u(payload)}`;
  let sig;
  if (header.alg === "none") sig = Buffer.alloc(0);
  else if (header.alg?.startsWith("PS")) sig = cryptoSign("sha256", Buffer.from(input), { key: kp.privateKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST });
  else if (header.alg?.startsWith("ES")) sig = cryptoSign("sha256", Buffer.from(input), { key: kp.privateKey, dsaEncoding: "ieee-p1363" });
  else if (header.alg === "EdDSA") sig = cryptoSign(null, Buffer.from(input), kp.privateKey);
  else sig = cryptoSign("sha256", Buffer.from(input), kp.privateKey);
  return `${input}.${sig.toString("base64url")}`;
}

const now = () => Math.floor(Date.now() / 1000);

// Local MCP resource + authorization server + JWKS. mutate(cfg) tweaks the clean config.
async function startServer(mutate = () => {}) {
  const cfg = {
    challenge: (b) => `Bearer realm="mcp", resource_metadata="${b}/.well-known/oauth-protected-resource/mcp"`,
    getStatus: 401,
    prmResource: (b) => `${b}/mcp`,
    prmStatus: 200,
    asIssuer: (b) => b,
    pkce: ["S256"],
    registration: true,
    jwks: () => ({ keys: [pub(rsa, { kid: "rsa-1", use: "sig", alg: "RS256" }), pub(ec, { kid: "ec-1", use: "sig", alg: "ES256" })] }),
    qaSeen: [],
  };
  mutate(cfg);
  const server = http.createServer((req, res) => {
    const b = `http://127.0.0.1:${server.address().port}`;
    cfg.qaSeen.push(req.headers["x-pilot-qa"]);
    const json = (status, obj, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(typeof obj === "string" ? obj : JSON.stringify(obj));
    };
    const p = req.url.split("?")[0];
    if (p === "/mcp") {
      req.resume();
      return json(cfg.getStatus, { error: "unauthorized" }, cfg.getStatus === 401 ? { "www-authenticate": cfg.challenge(b) } : {});
    }
    if (p === "/.well-known/oauth-protected-resource/mcp" || p === "/.well-known/oauth-protected-resource") {
      if (cfg.prmStatus !== 200) return json(cfg.prmStatus, { error: "nope" });
      return json(200, { resource: cfg.prmResource(b), authorization_servers: [cfg.asIssuer(b)], scopes_supported: ["mcp:read"] });
    }
    if (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/openid-configuration") {
      const doc = { issuer: cfg.asIssuer(b), authorization_endpoint: `${b}/authorize`, token_endpoint: `${b}/token`, jwks_uri: `${b}/jwks.json` };
      if (cfg.pkce) doc.code_challenge_methods_supported = cfg.pkce;
      if (cfg.registration) doc.registration_endpoint = `${b}/register`;
      return json(200, doc);
    }
    if (p === "/jwks.json") return json(200, cfg.jwks());
    return json(404, { error: "not found" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, cfg, close: () => new Promise((r) => server.close(r)) };
}

async function withServer(mutate, fn) {
  const s = await startServer(mutate);
  try {
    return await fn(s);
  } finally {
    await s.close();
  }
}

const ids = (r) => r.checks.filter((c) => c.status === "fail").map((c) => c.id);

test("clean resource chain passes end to end", async () => {
  await withServer(() => {}, async (s) => {
    const r = await runCli([`${s.base}/mcp`, "--json"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.verdict, "PASS");
    assert.equal(j.mode, "resource");
    assert.equal(j.prm.url, `${s.base}/.well-known/oauth-protected-resource/mcp`);
    assert.equal(j.jwks.keyCount, 2);
    assert.ok(j.checks.some((c) => c.id === "CHALLENGE" && c.status === "pass"));
    assert.ok(s.cfg.qaSeen.length > 0 && s.cfg.qaSeen.every((v) => v === "1"));
  });
});

test("PRM trailing-slash drift fails", async () => {
  await withServer((c) => { c.prmResource = (b) => `${b}/mcp/`; }, async (s) => {
    const r = await runCli([`${s.base}/mcp`, "--json"]);
    assert.equal(r.code, 1);
    const j = JSON.parse(r.stdout);
    assert.ok(ids(j).includes("PRM_RESOURCE"));
    assert.match(j.checks.find((c) => c.id === "PRM_RESOURCE").message, /trailing-slash/);
  });
});

test("falls back to well-known PRM when challenge lacks resource_metadata", async () => {
  await withServer((c) => { c.challenge = () => 'Bearer realm="mcp"'; }, async (s) => {
    const r = await runCli([`${s.base}/mcp`, "--json"]);
    assert.equal(r.code, 0, r.stdout);
    const j = JSON.parse(r.stdout);
    assert.equal(j.checks.find((c) => c.id === "CHALLENGE").status, "warn");
    assert.equal(j.prm.url, `${s.base}/.well-known/oauth-protected-resource/mcp`);
  });
});

test("POST probe finds challenge when GET is not 401", async () => {
  await withServer((c) => { c.getStatus = 405; }, async (s) => {
    const r = await runCli([`${s.base}/mcp`, "--json"]);
    assert.equal(r.code, 0, r.stdout);
  });
});

async function startIssuerServer({ listed, metaIssuer }) {
  const server = http.createServer((req, res) => {
    const b = `http://127.0.0.1:${server.address().port}`;
    const json = (status, obj, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(obj)); };
    const p = req.url.split("?")[0];
    if (p === "/mcp") return json(401, {}, { "www-authenticate": `Bearer resource_metadata="${b}/.well-known/oauth-protected-resource/mcp"` });
    if (p === "/.well-known/oauth-protected-resource/mcp") return json(200, { resource: `${b}/mcp`, authorization_servers: [listed(b)] });
    if (p.startsWith("/.well-known/oauth-authorization-server")) return json(200, { issuer: metaIssuer(b), code_challenge_methods_supported: ["S256"], registration_endpoint: `${b}/register`, jwks_uri: `${b}/jwks.json` });
    if (p === "/jwks.json") return json(200, { keys: [pub(rsa, { kid: "rsa-1", use: "sig", alg: "RS256" })] });
    return json(404, {});
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test("issuer trailing-slash drift fails", async () => {
  const s = await startIssuerServer({ listed: (b) => `${b}/`, metaIssuer: (b) => b });
  try {
    const r = await runCli([`${s.base}/mcp`, "--json"]);
    assert.equal(r.code, 1, r.stdout);
    const c = JSON.parse(r.stdout).checks.find((c) => c.id === "AS_ISSUER");
    assert.equal(c.status, "fail");
    assert.match(c.message, /trailing-slash/);
  } finally {
    await s.close();
  }
});

test("issuer exact match with path passes", async () => {
  const s = await startIssuerServer({ listed: (b) => `${b}/tenant`, metaIssuer: (b) => `${b}/tenant` });
  try {
    const r = await runCli([`${s.base}/mcp`, "--json"]);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(JSON.parse(r.stdout).authorizationServer.issuer, `${s.base}/tenant`);
  } finally {
    await s.close();
  }
});

test("missing S256 PKCE fails", async () => {
  await withServer((c) => { c.pkce = ["plain"]; }, async (s) => {
    const r = await runCli([`${s.base}/mcp`, "--json"]);
    assert.equal(r.code, 1);
    assert.ok(ids(JSON.parse(r.stdout)).includes("AS_PKCE"));
  });
});

test("missing registration_endpoint fails", async () => {
  await withServer((c) => { c.registration = false; }, async (s) => {
    const r = await runCli([`${s.base}/mcp`, "--json"]);
    assert.equal(r.code, 1);
    assert.ok(ids(JSON.parse(r.stdout)).includes("AS_DCR"));
  });
});

test("direct PRM URL inspects AS and JWKS", async () => {
  await withServer(() => {}, async (s) => {
    const r = await runCli([`${s.base}/.well-known/oauth-protected-resource/mcp`, "--json"]);
    const j = JSON.parse(r.stdout);
    assert.equal(j.mode, "direct-prm");
    assert.equal(r.code, 0, r.stdout);
  });
});

test("direct AS metadata URL inspects JWKS", async () => {
  await withServer(() => {}, async (s) => {
    const r = await runCli([`${s.base}/.well-known/oauth-authorization-server`, "--json"]);
    const j = JSON.parse(r.stdout);
    assert.equal(j.mode, "direct-as");
    assert.equal(r.code, 0, r.stdout);
    assert.equal(j.jwks.keyCount, 2);
  });
});

test("direct JWKS URL validates keys", async () => {
  await withServer(() => {}, async (s) => {
    const r = await runCli([`${s.base}/jwks.json`, "--json"]);
    const j = JSON.parse(r.stdout);
    assert.equal(j.mode, "direct-jwks");
    assert.equal(r.code, 0, r.stdout);
  });
});

test("embedded private RSA parameters fail", async () => {
  await withServer((c) => { c.jwks = () => ({ keys: [priv(rsa, { kid: "leak", use: "sig" })] }); }, async (s) => {
    const r = await runCli([`${s.base}/mcp`, "--json"]);
    assert.equal(r.code, 1);
    assert.ok(ids(JSON.parse(r.stdout)).includes("JWKS:PRIVATE_KEY_EXPOSED"));
  });
});

test("symmetric oct key and HS256 fail", async () => {
  await withServer((c) => { c.jwks = () => ({ keys: [{ kty: "oct", k: "c2VjcmV0", kid: "s", alg: "HS256", use: "sig" }] }); }, async (s) => {
    const r = await runCli([`${s.base}/jwks.json`, "--json"]);
    const f = ids(JSON.parse(r.stdout));
    assert.equal(r.code, 1);
    assert.ok(f.includes("JWKS:SYMMETRIC_KEY"));
    assert.ok(f.includes("JWKS:ALG_SYMMETRIC"));
  });
});

test("alg none fails", async () => {
  await withServer((c) => { c.jwks = () => ({ keys: [pub(rsa, { kid: "n", use: "sig", alg: "none" })] }); }, async (s) => {
    const r = await runCli([`${s.base}/jwks.json`, "--json"]);
    assert.equal(r.code, 1);
    assert.ok(ids(JSON.parse(r.stdout)).includes("JWKS:ALG_NONE"));
  });
});

test("duplicate kid fails", async () => {
  await withServer((c) => { c.jwks = () => ({ keys: [pub(rsa, { kid: "dup", use: "sig" }), pub(ec, { kid: "dup", use: "sig" })] }); }, async (s) => {
    const r = await runCli([`${s.base}/jwks.json`, "--json"]);
    assert.equal(r.code, 1);
    assert.ok(ids(JSON.parse(r.stdout)).includes("JWKS:KID_DUPLICATE"));
  });
});

test("broken RSA modulus fails import", async () => {
  await withServer((c) => { c.jwks = () => ({ keys: [{ kty: "RSA", kid: "bad", use: "sig", n: "!!!", e: "AQAB" }] }); }, async (s) => {
    const r = await runCli([`${s.base}/jwks.json`, "--json"]);
    assert.equal(r.code, 1);
    assert.ok(ids(JSON.parse(r.stdout)).includes("JWKS:KEY_PARAMS_INVALID"));
  });
});

test("OKP Ed25519 key validates", async () => {
  await withServer((c) => { c.jwks = () => ({ keys: [pub(ed, { kid: "ed", use: "sig", alg: "EdDSA" })] }); }, async (s) => {
    const r = await runCli([`${s.base}/jwks.json`, "--json"]);
    assert.equal(r.code, 0, r.stdout);
  });
});

test("valid RS256 token passes with matching iss, aud, exp", async () => {
  await withServer(() => {}, async (s) => {
    const tok = makeJwt({ alg: "RS256", kid: "rsa-1" }, { iss: s.base, aud: `${s.base}/mcp`, exp: now() + 600 });
    const r = await runCli([`${s.base}/mcp`, "--token", tok, "--json"]);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(JSON.parse(r.stdout).token.ok, true);
  });
});

test("PS256 and ES256 and EdDSA tokens verify", async () => {
  await withServer((c) => { c.jwks = () => ({ keys: [pub(rsa, { kid: "r", use: "sig" }), pub(ec, { kid: "e", use: "sig" }), pub(ed, { kid: "d", use: "sig" })] }); }, async (s) => {
    for (const [alg, kid, kp] of [["PS256", "r", rsa], ["ES256", "e", ec], ["EdDSA", "d", ed]]) {
      const tok = makeJwt({ alg, kid }, { iss: s.base, aud: `${s.base}/mcp`, exp: now() + 600 }, kp);
      const r = await runCli([`${s.base}/mcp`, "--token", tok, "--json"]);
      assert.equal(r.code, 0, alg + " " + r.stdout);
    }
  });
});

test("tampered token signature fails", async () => {
  await withServer(() => {}, async (s) => {
    const tok = makeJwt({ alg: "RS256", kid: "rsa-1" }, { iss: s.base, aud: `${s.base}/mcp`, exp: now() + 600 });
    const parts = tok.split(".");
    parts[1] = b64u({ iss: s.base, aud: `${s.base}/mcp`, exp: now() + 9999, admin: true });
    const r = await runCli([`${s.base}/mcp`, "--token", parts.join("."), "--json"]);
    assert.equal(r.code, 1);
    assert.ok(ids(JSON.parse(r.stdout)).includes("TOKEN:SIGNATURE"));
  });
});

test("expired token fails", async () => {
  await withServer(() => {}, async (s) => {
    const tok = makeJwt({ alg: "RS256", kid: "rsa-1" }, { iss: s.base, aud: `${s.base}/mcp`, exp: now() - 3600 });
    const r = await runCli([`${s.base}/mcp`, "--token", tok, "--json"]);
    assert.equal(r.code, 1);
    assert.ok(ids(JSON.parse(r.stdout)).includes("TOKEN:EXP"));
  });
});

test("wrong issuer and wrong audience fail", async () => {
  await withServer(() => {}, async (s) => {
    const tok = makeJwt({ alg: "RS256", kid: "rsa-1" }, { iss: "https://evil.example", aud: "https://other.example", exp: now() + 600 });
    const r = await runCli([`${s.base}/mcp`, "--token", tok, "--json"]);
    const f = ids(JSON.parse(r.stdout));
    assert.equal(r.code, 1);
    assert.ok(f.includes("TOKEN:ISS"));
    assert.ok(f.includes("TOKEN:AUD"));
  });
});

test("unknown kid and alg none token fail", async () => {
  await withServer(() => {}, async (s) => {
    const tok = makeJwt({ alg: "RS256", kid: "ghost" }, { exp: now() + 600 });
    let r = await runCli([`${s.base}/mcp`, "--token", tok, "--json"]);
    assert.equal(r.code, 1);
    assert.ok(ids(JSON.parse(r.stdout)).includes("TOKEN:KID"));
    const none = `${b64u({ alg: "none" })}.${b64u({ exp: now() + 600 })}.`;
    r = await runCli([`${s.base}/mcp`, "--token", none, "--json"]);
    assert.equal(r.code, 1);
    assert.ok(ids(JSON.parse(r.stdout)).includes("TOKEN:ALG"));
  });
});

test("missing PRM fails", async () => {
  await withServer((c) => { c.prmStatus = 404; }, async (s) => {
    const r = await runCli([`${s.base}/mcp`, "--json"]);
    assert.equal(r.code, 1);
    assert.ok(ids(JSON.parse(r.stdout)).includes("PRM"));
  });
});

test("text output includes verdict", async () => {
  await withServer(() => {}, async (s) => {
    const r = await runCli([`${s.base}/mcp`]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /verdict: PASS/);
  });
});

test("usage errors exit 2, help and version exit 0", async () => {
  assert.equal((await runCli([])).code, 2);
  assert.equal((await runCli(["not-a-url"])).code, 2);
  assert.equal((await runCli(["https://a.example", "--bogus"])).code, 2);
  assert.equal((await runCli(["https://a.example", "--timeout", "abc"])).code, 2);
  assert.equal((await runCli(["https://a.example", "--token", "abc"])).code, 2);
  const h = await runCli(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /Usage:/);
  const v = await runCli(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "0.9.0");
});

test("unit: WWW-Authenticate parser handles quoted commas", () => {
  const c = parseWwwAuthenticate('Bearer realm="a, b", resource_metadata="https://x.example/.well-known/oauth-protected-resource", error="invalid_token"');
  assert.equal(c[0].scheme, "Bearer");
  assert.equal(c[0].params.realm, "a, b");
  assert.equal(c[0].params.resource_metadata, "https://x.example/.well-known/oauth-protected-resource");
});

test("unit: candidate builders follow RFC 8615 insertion", () => {
  assert.deepEqual(prmCandidates("https://x.example/mcp").map((c) => c.url), [
    "https://x.example/.well-known/oauth-protected-resource/mcp",
    "https://x.example/.well-known/oauth-protected-resource",
  ]);
  assert.ok(asCandidates("https://as.example/tenant").some((c) => c.url === "https://as.example/tenant/.well-known/openid-configuration"));
  assert.equal(resourceFromPrmUrl("https://x.example/.well-known/oauth-protected-resource/mcp"), "https://x.example/mcp");
  assert.equal(resourceFromPrmUrl("https://x.example/.well-known/oauth-protected-resource"), "https://x.example");
});

test("unit: validateJwks and decodeJwt", () => {
  assert.equal(validateJwks({ keys: [pub(rsa, { kid: "a", use: "sig" })] }).ok, true);
  assert.equal(validateJwks({}).ok, false);
  const tok = makeJwt({ alg: "RS256", kid: "a" }, { sub: "x" });
  assert.equal(decodeJwt(tok).header.kid, "a");
  assert.equal(verifyJwt(tok, { keys: [pub(rsa, { kid: "a", use: "sig" })] }).ok, true);
});
