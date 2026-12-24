// oauth-prm-jwks-inspector library. Zero dependencies, Node 22 built-ins only.
import { createPublicKey, verify as cryptoVerify, constants } from "node:crypto";

export const VERSION = "0.9.0";
export const TOOL = "oauth-prm-jwks-inspector";
const MAX_BODY = 2_000_000;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const PRIVATE_PARAMS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"];
const PUBLIC_KTY = new Set(["RSA", "EC", "OKP"]);

// ---------- URL helpers (RFC 8615 well-known insertion) ----------

export function parseHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

const stripSlash = (p) => p.replace(/\/+$/, "");

export function insertedWellKnown(identifier, name) {
  const u = parseHttpUrl(identifier);
  if (!u) return null;
  const path = u.pathname === "/" ? "" : stripSlash(u.pathname);
  return path ? `${u.origin}/.well-known/${name}${path}` : null;
}

export function rootWellKnown(identifier, name) {
  const u = parseHttpUrl(identifier);
  return u ? `${u.origin}/.well-known/${name}` : null;
}

export function appendedWellKnown(identifier, name) {
  const u = parseHttpUrl(identifier);
  if (!u) return null;
  const path = u.pathname === "/" ? "" : stripSlash(u.pathname);
  return path ? `${u.origin}${path}/.well-known/${name}` : null;
}

function uniqBy(list, key) {
  const seen = new Set();
  return list.filter((x) => x && (seen.has(x[key]) ? false : (seen.add(x[key]), true)));
}

export function prmCandidates(resourceUrl, resourceMetadata) {
  const out = [];
  if (resourceMetadata) out.push({ url: resourceMetadata, source: "resource_metadata" });
  const ins = insertedWellKnown(resourceUrl, "oauth-protected-resource");
  if (ins) out.push({ url: ins, source: "path-aware" });
  out.push({ url: rootWellKnown(resourceUrl, "oauth-protected-resource"), source: "root" });
  return uniqBy(out, "url");
}

export function asCandidates(issuer) {
  const out = [];
  const push = (url, source) => url && out.push({ url, source });
  const direct = parseHttpUrl(issuer);
  if (direct && /\/\.well-known\/(oauth-authorization-server|openid-configuration)/.test(direct.pathname)) {
    push(issuer, "direct");
  }
  push(insertedWellKnown(issuer, "oauth-authorization-server"), "rfc8414-path-aware");
  push(rootWellKnown(issuer, "oauth-authorization-server"), "rfc8414-root");
  push(appendedWellKnown(issuer, "openid-configuration"), "oidc-path-appended");
  push(insertedWellKnown(issuer, "openid-configuration"), "oidc-path-aware");
  push(rootWellKnown(issuer, "openid-configuration"), "oidc-root");
  return uniqBy(out, "url");
}

// Derive the resource identifier implied by a PRM well-known URL (RFC 9728 section 3.1).
export function resourceFromPrmUrl(prmUrl) {
  const u = parseHttpUrl(prmUrl);
  if (!u) return null;
  const m = /^\/\.well-known\/oauth-protected-resource(\/.*)?$/.exec(u.pathname);
  if (!m) return null;
  return m[1] ? `${u.origin}${m[1]}` : u.origin;
}

// ---------- WWW-Authenticate parser ----------

const TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+/;

export function parseWwwAuthenticate(header) {
  const challenges = [];
  if (typeof header !== "string" || header.trim() === "") return challenges;
  const s = header;
  let i = 0;
  const skipWs = () => { while (i < s.length && (s[i] === " " || s[i] === "\t")) i++; };
  const skipCommas = () => { for (;;) { skipWs(); if (s[i] === ",") { i++; continue; } break; } };
  const readToken = () => { const m = TOKEN_RE.exec(s.slice(i)); if (!m) return null; i += m[0].length; return m[0]; };
  const readQuoted = () => {
    i++;
    let out = "";
    while (i < s.length) {
      const c = s[i++];
      if (c === "\\" && i < s.length) { out += s[i++]; continue; }
      if (c === '"') return out;
      out += c;
    }
    return out;
  };
  const readValue = () => {
    if (s[i] === '"') return readQuoted();
    const start = i;
    while (i < s.length && s[i] !== "," && s[i] !== " " && s[i] !== "\t") i++;
    return s.slice(start, i);
  };
  skipCommas();
  while (i < s.length) {
    const scheme = readToken();
    if (!scheme) { i++; continue; }
    const challenge = { scheme, params: {} };
    challenges.push(challenge);
    skipWs();
    if (i < s.length && s[i] !== ",") {
      const save = i;
      const t = readToken();
      let j = i;
      while (j < s.length && (s[j] === " " || s[j] === "\t")) j++;
      const isParam = t !== null && s[j] === "=";
      i = save;
      if (t !== null && !isParam) {
        while (i < s.length && s[i] !== "," && s[i] !== " " && s[i] !== "\t") i++;
        skipCommas();
        continue;
      }
    }
    for (;;) {
      skipCommas();
      if (i >= s.length) break;
      const save = i;
      const name = readToken();
      if (!name) { i++; continue; }
      skipWs();
      if (s[i] !== "=") { i = save; break; }
      i++;
      skipWs();
      challenge.params[name.toLowerCase()] = readValue();
    }
  }
  return challenges;
}

// ---------- HTTP ----------

export async function httpGet(url, { timeoutMs = 10000, method = "GET", body, headers = {} } = {}) {
  let current = url;
  for (let hop = 0; hop <= 5; hop++) {
    let res;
    try {
      res = await fetch(current, {
        method,
        headers: {
          accept: "application/json, */*;q=0.1",
          "user-agent": `${TOOL}/${VERSION}`,
          "x-pilot-qa": "1",
          ...headers,
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const cause = err?.cause?.code || err?.cause?.message || err?.name || String(err);
      return { url: current, status: 0, headers: {}, body: "", error: `${method} ${current} failed: ${cause}` };
    }
    const text = await res.text().catch(() => "");
    const h = {};
    for (const [k, v] of res.headers) h[k.toLowerCase()] = v;
    if (REDIRECTS.has(res.status) && h.location && method === "GET") {
      current = new URL(h.location, current).href;
      continue;
    }
    return { url: current, status: res.status, headers: h, body: text.slice(0, MAX_BODY) };
  }
  return { url: current, status: 0, headers: {}, body: "", error: `too many redirects from ${url}` };
}

function parseJson(text) {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

const B64U = /^[A-Za-z0-9_-]+$/;
const CURVE_BYTES = { "P-256": 32, "P-384": 48, "P-521": 66, secp256k1: 32 };

function b64uLen(v) {
  if (typeof v !== "string" || !B64U.test(v)) return -1;
  return Buffer.from(v, "base64url").length;
}

// Structural checks that node:crypto import alone does not enforce (RSA accepts junk base64url).
export function checkPublicParams(jwk) {
  if (jwk.kty === "RSA") {
    const nLen = b64uLen(jwk.n);
    const eLen = b64uLen(jwk.e);
    if (nLen < 0) return "RSA modulus n is missing or not unpadded base64url";
    if (eLen < 0) return "RSA exponent e is missing or not unpadded base64url";
    const first = Buffer.from(jwk.n, "base64url")[0];
    const bits = nLen * 8 - (first === 0 ? 8 : Math.clz32(first) - 24);
    if (bits < 2048) return `RSA modulus is ${bits} bits; 2048 bits is the minimum for signing keys`;
    return null;
  }
  if (jwk.kty === "EC") {
    const size = CURVE_BYTES[jwk.crv];
    if (!size) return `EC curve ${JSON.stringify(jwk.crv)} is not P-256, P-384, P-521, or secp256k1`;
    if (b64uLen(jwk.x) !== size || b64uLen(jwk.y) !== size) return `EC coordinates x and y must be ${size} byte unpadded base64url values for ${JSON.stringify(jwk.crv)}`;
    return null;
  }
  if (jwk.kty === "OKP") {
    const size = jwk.crv === "Ed25519" || jwk.crv === "X25519" ? 32 : jwk.crv === "Ed448" ? 57 : jwk.crv === "X448" ? 56 : 0;
    if (!size) return `OKP curve ${JSON.stringify(jwk.crv)} is not Ed25519, Ed448, X25519, or X448`;
    if (b64uLen(jwk.x) !== size) return `OKP x must be a ${size} byte unpadded base64url value for ${JSON.stringify(jwk.crv)}`;
    return null;
  }
  return null;
}

// ---------- JWKS validation ----------

export function validateJwks(jwks) {
  const findings = [];
  const keys = [];
  const add = (level, code, message, index) => findings.push({ level, code, message, ...(index === undefined ? {} : { index }) });
  if (!jwks || typeof jwks !== "object" || !Array.isArray(jwks.keys)) {
    add("fail", "JWKS_SHAPE", "JWKS document must be a JSON object with a keys array");
    return { ok: false, keyCount: 0, keys, findings };
  }
  if (jwks.keys.length === 0) add("fail", "JWKS_EMPTY", "JWKS keys array is empty");
  const kids = new Map();
  jwks.keys.forEach((jwk, index) => {
    const info = { index, kty: null, kid: null, use: null, alg: null, importable: false, issues: [] };
    keys.push(info);
    const issue = (level, code, message) => { add(level, code, message, index); info.issues.push(code); };
    if (!jwk || typeof jwk !== "object" || Array.isArray(jwk)) {
      issue("fail", "JWK_SHAPE", `key[${index}] is not a JSON object`);
      return;
    }
    info.kty = jwk.kty ?? null;
    info.kid = typeof jwk.kid === "string" ? jwk.kid : null;
    info.use = jwk.use ?? null;
    info.alg = jwk.alg ?? null;
    if (typeof jwk.kid === "string") {
      if (kids.has(jwk.kid)) issue("fail", "KID_DUPLICATE", `key[${index}] repeats kid "${jwk.kid}" first seen at key[${kids.get(jwk.kid)}]`);
      else kids.set(jwk.kid, index);
    } else {
      issue("warn", "KID_MISSING", `key[${index}] has no kid`);
    }
    const algUpper = typeof jwk.alg === "string" ? jwk.alg.toUpperCase() : null;
    if (jwk.kty === "oct") issue("fail", "SYMMETRIC_KEY", `key[${index}] is a symmetric oct key and must never appear in a public JWKS`);
    else if (!PUBLIC_KTY.has(jwk.kty)) issue("fail", "KTY_INVALID", `key[${index}] has kty ${JSON.stringify(jwk.kty)}; expected RSA, EC, or OKP`);
    if (algUpper === "NONE") issue("fail", "ALG_NONE", `key[${index}] declares alg "none"`);
    else if (algUpper && /^HS(256|384|512)$/.test(algUpper)) issue("fail", "ALG_SYMMETRIC", `key[${index}] declares symmetric alg ${jwk.alg} in a public JWKS`);
    const leaked = PRIVATE_PARAMS.filter((p) => p in jwk);
    if (leaked.length) issue("fail", "PRIVATE_KEY_EXPOSED", `key[${index}] embeds private key parameters: ${leaked.join(", ")}`);
    if (jwk.use === undefined) issue("warn", "USE_MISSING", `key[${index}] has no use; sig is recommended for signing keys`);
    else if (jwk.use !== "sig") issue("warn", "USE_NOT_SIG", `key[${index}] has use "${jwk.use}" instead of sig`);
    if (jwk.key_ops !== undefined && Array.isArray(jwk.key_ops) && !jwk.key_ops.includes("verify")) {
      issue("warn", "KEY_OPS_NO_VERIFY", `key[${index}] key_ops does not include verify`);
    }
    if (PUBLIC_KTY.has(jwk.kty) && leaked.length === 0) {
      const shape = checkPublicParams(jwk);
      if (shape) issue("fail", "KEY_PARAMS_INVALID", `key[${index}] ${shape}`);
    }
    if (PUBLIC_KTY.has(jwk.kty) && leaked.length === 0 && !info.issues.includes("KEY_PARAMS_INVALID")) {
      try {
        const pub = { ...jwk };
        createPublicKey({ key: pub, format: "jwk" });
        info.importable = true;
      } catch (e) {
        issue("fail", "KEY_IMPORT_FAILED", `key[${index}] does not import as a public key: ${e.message}`);
      }
    } else if (leaked.length) {
      issue("fail", "KEY_IMPORT_SKIPPED", `key[${index}] skipped public import because private parameters are present`);
    }
  });
  const ok = !findings.some((f) => f.level === "fail");
  return { ok, keyCount: jwks.keys.length, keys, findings };
}

// ---------- JWT verification ----------

export function decodeJwt(token) {
  if (typeof token !== "string") throw new Error("token must be a string");
  const parts = token.trim().split(".");
  if (parts.length !== 3) throw new Error("token must have three dot separated parts");
  const dec = (p, label) => {
    try {
      return JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    } catch {
      throw new Error(`token ${label} is not base64url JSON`);
    }
  };
  const header = dec(parts[0], "header");
  const payload = dec(parts[1], "payload");
  if (!header || typeof header !== "object" || !payload || typeof payload !== "object") throw new Error("token header and payload must be JSON objects");
  return { header, payload, signingInput: Buffer.from(`${parts[0]}.${parts[1]}`), signature: Buffer.from(parts[2], "base64url") };
}

export function verifyWithJwk(alg, jwk, data, signature) {
  const key = createPublicKey({ key: jwk, format: "jwk" });
  const m = /^(RS|PS|ES)(256|384|512)$/.exec(alg);
  if (m) {
    const hash = `sha${m[2]}`;
    if (m[1] === "RS") {
      if (jwk.kty !== "RSA") return false;
      return cryptoVerify(hash, data, key, signature);
    }
    if (m[1] === "PS") {
      if (jwk.kty !== "RSA") return false;
      return cryptoVerify(hash, data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, signature);
    }
    if (jwk.kty !== "EC") return false;
    return cryptoVerify(hash, data, { key, dsaEncoding: "ieee-p1363" }, signature);
  }
  if (alg === "EdDSA") {
    if (jwk.kty !== "OKP") return false;
    return cryptoVerify(null, data, key, signature);
  }
  throw new Error(`algorithm ${alg} is not an asymmetric signature algorithm`);
}

export function verifyJwt(token, jwks, { issuer = null, audience = null, now = Math.floor(Date.now() / 1000), leeway = 60 } = {}) {
  const checks = [];
  const add = (name, status, message) => checks.push({ name, status, message });
  let decoded;
  try {
    decoded = decodeJwt(token);
  } catch (e) {
    add("decode", "fail", e.message);
    return { ok: false, checks };
  }
  const { header, payload } = decoded;
  const alg = typeof header.alg === "string" ? header.alg : "";
  if (!alg || alg.toLowerCase() === "none" || /^HS/i.test(alg)) {
    add("alg", "fail", `token alg ${JSON.stringify(header.alg)} is not an asymmetric signature algorithm`);
    return { ok: false, header, payload, checks };
  }
  add("alg", "pass", `token alg ${alg}`);
  const all = Array.isArray(jwks?.keys) ? jwks.keys.filter((k) => k && typeof k === "object") : [];
  let candidates;
  if (typeof header.kid === "string") {
    candidates = all.filter((k) => k.kid === header.kid);
    if (candidates.length === 0) {
      add("kid", "fail", `no JWKS key matches kid "${header.kid}"`);
      return { ok: false, header, payload, checks };
    }
    add("kid", "pass", `kid "${header.kid}" matches ${candidates.length} JWKS key`);
  } else {
    candidates = all;
    add("kid", "warn", "token header has no kid; trying every JWKS key");
  }
  candidates = candidates.filter((k) => (k.alg === undefined || k.alg === alg) && (k.use === undefined || k.use === "sig"));
  if (candidates.length === 0) {
    add("signature", "fail", `no candidate key allows alg ${alg} with use sig`);
    return { ok: false, header, payload, checks };
  }
  let verified = false;
  let lastErr = null;
  for (const k of candidates) {
    try {
      if (verifyWithJwk(alg, k, decoded.signingInput, decoded.signature)) { verified = true; break; }
    } catch (e) {
      lastErr = e.message;
    }
  }
  add("signature", verified ? "pass" : "fail", verified ? "signature verified against JWKS" : `signature did not verify${lastErr ? `: ${lastErr}` : ""}`);

  if (payload.exp === undefined) add("exp", "warn", "token has no exp claim");
  else if (typeof payload.exp !== "number") add("exp", "fail", "exp claim is not a number");
  else if (now > payload.exp + leeway) add("exp", "fail", `token expired at ${new Date(payload.exp * 1000).toISOString()}`);
  else add("exp", "pass", `token valid until ${new Date(payload.exp * 1000).toISOString()}`);
  if (typeof payload.nbf === "number" && now + leeway < payload.nbf) add("nbf", "fail", "token is not yet valid (nbf)");

  if (issuer) {
    if (payload.iss === issuer) add("iss", "pass", `iss matches ${issuer}`);
    else add("iss", "fail", `iss ${JSON.stringify(payload.iss)} does not match ${issuer}`);
  } else if (payload.iss !== undefined) add("iss", "info", `iss is ${JSON.stringify(payload.iss)}`);

  if (audience) {
    const auds = Array.isArray(payload.aud) ? payload.aud : payload.aud === undefined ? [] : [payload.aud];
    const strip = (s) => (typeof s === "string" ? s.replace(/\/+$/, "") : s);
    if (auds.includes(audience)) add("aud", "pass", `aud includes ${audience}`);
    else if (auds.some((a) => strip(a) === strip(audience))) add("aud", "warn", `aud ${JSON.stringify(payload.aud)} matches ${audience} except for trailing slash`);
    else add("aud", "fail", `aud ${JSON.stringify(payload.aud)} does not include ${audience}`);
  } else if (payload.aud !== undefined) add("aud", "info", `aud is ${JSON.stringify(payload.aud)}`);

  return { ok: !checks.some((c) => c.status === "fail"), header, payload, checks };
}

// ---------- End-to-end inspection ----------

function identifierDrift(expected, actual) {
  if (expected === actual) return null;
  if (typeof actual !== "string") return "missing";
  if (stripSlash(expected) === stripSlash(actual)) return "trailing-slash";
  try {
    const a = new URL(expected);
    const b = new URL(actual);
    if (a.origin.toLowerCase() === b.origin.toLowerCase() && stripSlash(a.pathname) === stripSlash(b.pathname)) return "case-or-slash";
  } catch {}
  return "different";
}

export async function inspect(inputUrl, { timeoutMs = 10000, token = null } = {}) {
  const input = String(inputUrl);
  const checks = [];
  const add = (id, status, message) => checks.push({ id, status, message });
  const report = {
    tool: TOOL,
    version: VERSION,
    input,
    mode: null,
    resource: null,
    challenge: null,
    prm: null,
    authorizationServer: null,
    jwks: null,
    token: null,
    checks,
    verdict: "FAIL",
  };
  const finish = () => {
    report.verdict = checks.some((c) => c.status === "fail") ? "FAIL" : "PASS";
    report.exitCode = report.verdict === "PASS" ? 0 : 1;
    return report;
  };

  const u = parseHttpUrl(input);
  if (!u) {
    add("INPUT", "fail", `input must be an absolute http(s) URL: ${input}`);
    return finish();
  }

  let prmDoc = null;
  let prmUrl = null;
  let expectedResource = null;
  let asDoc = null;
  let asUrl = null;
  let asIssuerExpected = null;
  let jwksDoc = null;
  let jwksUrl = null;

  const path = u.pathname;
  const isPrmPath = /\/\.well-known\/oauth-protected-resource(\/|$)/.test(path);
  const isAsPath = /\/\.well-known\/(oauth-authorization-server|openid-configuration)(\/|$)/.test(path);
  const isJwksPath = /jwks/i.test(path);

  let first = null;
  if (isPrmPath || isAsPath || isJwksPath) first = await httpGet(input, { timeoutMs });

  const classify = (doc) => {
    if (!doc) return null;
    if (Array.isArray(doc.keys)) return "jwks";
    if (typeof doc.issuer === "string" && (doc.jwks_uri || doc.authorization_endpoint || doc.token_endpoint)) return "as";
    if (typeof doc.resource === "string" || Array.isArray(doc.authorization_servers)) return "prm";
    return null;
  };

  if (first && first.status === 200) {
    const doc = parseJson(first.body);
    const kind = classify(doc) ?? (isJwksPath ? "jwks" : isAsPath ? "as" : "prm");
    report.mode = `direct-${kind}`;
    if (kind === "jwks") { jwksDoc = doc; jwksUrl = input; }
    else if (kind === "as") { asDoc = doc; asUrl = input; }
    else { prmDoc = doc; prmUrl = input; expectedResource = resourceFromPrmUrl(input); }
    if (!doc) add("DIRECT", "fail", `${input} returned a body that is not JSON`);
  }

  if (!report.mode) {
    report.mode = "resource";
    expectedResource = input;
    // 1. Probe the resource for the Bearer challenge.
    let probe = first ?? (await httpGet(input, { timeoutMs }));
    if (probe.status !== 401 && probe.status !== 200) {
      const post = await httpGet(input, {
        timeoutMs,
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: TOOL, version: VERSION } } }),
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      });
      if (post.status === 401) probe = post;
    }
    if (probe.error) add("PROBE", "fail", probe.error);
    const wwwAuth = probe.headers["www-authenticate"];
    const bearer = parseWwwAuthenticate(wwwAuth).find((c) => c.scheme.toLowerCase() === "bearer") ?? null;
    const resourceMetadata = bearer?.params.resource_metadata ?? null;
    report.challenge = { status: probe.status, wwwAuthenticate: wwwAuth ?? null, resourceMetadata, scope: bearer?.params.scope ?? null };
    if (probe.status === 401 && bearer && resourceMetadata) add("CHALLENGE", "pass", `401 Bearer challenge advertises resource_metadata ${resourceMetadata}`);
    else if (probe.status === 401 && bearer) add("CHALLENGE", "warn", "401 Bearer challenge has no resource_metadata; using well-known PRM locations");
    else if (probe.status === 401) add("CHALLENGE", "warn", "401 response has no Bearer challenge; using well-known PRM locations");
    else if (!probe.error) add("CHALLENGE", "warn", `resource answered HTTP ${probe.status} without a 401 challenge; using well-known PRM locations`);

    // 2. Fetch PRM.
    const attempts = [];
    for (const c of prmCandidates(input, resourceMetadata)) {
      const r = await httpGet(c.url, { timeoutMs });
      const doc = r.status === 200 ? parseJson(r.body) : null;
      attempts.push({ ...c, status: r.status, ok: !!doc });
      if (doc) { prmDoc = doc; prmUrl = c.url; break; }
    }
    report.prmAttempts = attempts;
    if (!prmDoc) add("PRM", "fail", `no Protected Resource Metadata found at ${attempts.map((a) => a.url).join(", ")}`);
  }

  if (prmUrl && prmDoc) {
    const res = prmDoc.resource;
    report.resource = typeof res === "string" ? res : null;
    const drift = expectedResource ? identifierDrift(expectedResource, res) : null;
    if (!expectedResource) add("PRM_RESOURCE", typeof res === "string" ? "pass" : "fail", typeof res === "string" ? `PRM resource is ${res}` : "PRM has no resource identifier");
    else if (drift === null) add("PRM_RESOURCE", "pass", `PRM resource ${res} matches ${expectedResource} exactly`);
    else if (drift === "trailing-slash") add("PRM_RESOURCE", "fail", `PRM resource trailing-slash drift: PRM says ${JSON.stringify(res)}, resource is ${JSON.stringify(expectedResource)}`);
    else add("PRM_RESOURCE", "fail", `PRM resource mismatch (${drift}): PRM says ${JSON.stringify(res)}, resource is ${JSON.stringify(expectedResource)}`);
    report.prm = { url: prmUrl, resource: res ?? null, authorizationServers: prmDoc.authorization_servers ?? null, scopesSupported: prmDoc.scopes_supported ?? null };
  } else if (prmUrl && !prmDoc) {
    // direct PRM path returned non JSON handled above
  }

  // 3. Authorization server metadata.
  let servers = null;
  if (prmDoc) {
    servers = prmDoc.authorization_servers;
    if (!Array.isArray(servers) || servers.length === 0 || typeof servers[0] !== "string") {
      add("AS_LIST", "fail", "PRM authorization_servers is missing or empty");
      servers = null;
    } else {
      add("AS_LIST", "pass", `PRM lists ${servers.length} authorization server(s); inspecting ${servers[0]}`);
    }
  }

  if (asUrl && asDoc) {
    asIssuerExpected = typeof asDoc.issuer === "string" ? asDoc.issuer : null;
    if (!asDoc || typeof asDoc !== "object") add("AS_METADATA", "fail", `${asUrl} is not a JSON metadata document`);
  } else if (servers) {
    asIssuerExpected = servers[0];
    const attempts = [];
    for (const c of asCandidates(servers[0])) {
      const r = await httpGet(c.url, { timeoutMs });
      const doc = r.status === 200 ? parseJson(r.body) : null;
      attempts.push({ ...c, status: r.status, ok: !!doc });
      if (doc) { asDoc = doc; asUrl = c.url; break; }
    }
    report.asAttempts = attempts;
    if (!asDoc) add("AS_METADATA", "fail", `no authorization server metadata found for ${servers[0]}`);
  }

  if (asDoc) {
    const issuer = asDoc.issuer;
    if (report.mode === "direct-as") {
      add("AS_ISSUER", typeof issuer === "string" ? "pass" : "fail", typeof issuer === "string" ? `issuer is ${issuer}` : "metadata has no issuer");
    } else if (issuer === asIssuerExpected) add("AS_ISSUER", "pass", `issuer ${issuer} matches ${asIssuerExpected} exactly`);
    else {
      const drift = identifierDrift(asIssuerExpected, issuer);
      add("AS_ISSUER", "fail", `issuer mismatch (${drift}): metadata says ${JSON.stringify(issuer)}, expected ${JSON.stringify(asIssuerExpected)}`);
    }
    const pkce = asDoc.code_challenge_methods_supported;
    if (Array.isArray(pkce) && pkce.includes("S256")) add("AS_PKCE", "pass", "code_challenge_methods_supported includes S256");
    else add("AS_PKCE", "fail", `code_challenge_methods_supported ${JSON.stringify(pkce ?? null)} does not include S256`);
    if (typeof asDoc.registration_endpoint === "string" && parseHttpUrl(asDoc.registration_endpoint)) add("AS_DCR", "pass", `registration_endpoint ${asDoc.registration_endpoint}`);
    else add("AS_DCR", "fail", "registration_endpoint (Dynamic Client Registration) is missing");
    if (typeof asDoc.jwks_uri === "string" && parseHttpUrl(asDoc.jwks_uri)) {
      add("AS_JWKS_URI", "pass", `jwks_uri ${asDoc.jwks_uri}`);
      jwksUrl = asDoc.jwks_uri;
    } else add("AS_JWKS_URI", "fail", "jwks_uri is missing");
    report.authorizationServer = {
      url: asUrl,
      issuer: issuer ?? null,
      codeChallengeMethodsSupported: pkce ?? null,
      registrationEndpoint: asDoc.registration_endpoint ?? null,
      jwksUri: asDoc.jwks_uri ?? null,
      tokenEndpoint: asDoc.token_endpoint ?? null,
      authorizationEndpoint: asDoc.authorization_endpoint ?? null,
    };
  }

  // 4. JWKS.
  if (jwksUrl && !jwksDoc) {
    const r = await httpGet(jwksUrl, { timeoutMs });
    jwksDoc = r.status === 200 ? parseJson(r.body) : null;
    if (!jwksDoc) add("JWKS_FETCH", "fail", `jwks_uri ${jwksUrl} returned HTTP ${r.status}${r.error ? ` (${r.error})` : ""} or a non JSON body`);
  }
  if (jwksDoc) {
    const v = validateJwks(jwksDoc);
    for (const f of v.findings) add(`JWKS:${f.code}`, f.level, f.message);
    if (v.ok) add("JWKS", "pass", `${v.keyCount} JWK(s) validated: public key types, unique kid, no private parameters, importable`);
    report.jwks = { url: jwksUrl, keyCount: v.keyCount, keys: v.keys };
  } else if (jwksUrl === null && (asDoc || prmDoc)) {
    // already reported missing jwks_uri
  }

  // 5. Optional token verification.
  if (token) {
    const issuer = asDoc && typeof asDoc.issuer === "string" ? asDoc.issuer : null;
    const audience = report.resource ?? (report.mode === "resource" ? input : null);
    if (!jwksDoc) {
      report.token = { ok: false, checks: [{ name: "jwks", status: "fail", message: "no JWKS available to verify the token" }] };
    } else {
      report.token = verifyJwt(token, jwksDoc, { issuer, audience });
    }
    for (const c of report.token.checks) add(`TOKEN:${c.name.toUpperCase()}`, c.status === "info" ? "pass" : c.status, c.message);
  }

  return finish();
}

export function formatText(r) {
  const lines = [];
  lines.push(`${TOOL} ${VERSION}`);
  lines.push(`input: ${r.input}`);
  lines.push(`mode: ${r.mode}`);
  if (r.prm) lines.push(`prm: ${r.prm.url}`);
  if (r.authorizationServer) lines.push(`authorization server metadata: ${r.authorizationServer.url}`);
  if (r.jwks) lines.push(`jwks: ${r.jwks.url} (${r.jwks.keyCount} keys)`);
  lines.push("");
  for (const c of r.checks) lines.push(`[${c.status.toUpperCase().padEnd(4)}] ${c.id}: ${c.message}`);
  lines.push("");
  lines.push(`verdict: ${r.verdict}`);
  return lines.join("\n");
}
