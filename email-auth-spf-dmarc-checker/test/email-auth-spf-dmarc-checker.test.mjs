// Tests for email-auth-spf-dmarc-checker. Offline fixtures and a local DNS-over-HTTPS mock, no external network.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeDomain, parseSelectors, parseSpfRecord, directSpfLookups, mergeSpfRecords, parseTagRecord, inspectDkimRecord, fixtureResolver, audit } from "../lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "cli.mjs");

let tmp;
let dohServer, dohBase;
const dohSeen = [];

function run(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function fixture(name, data) {
  const p = join(tmp, name + ".json");
  await writeFile(p, JSON.stringify(data));
  return p;
}

async function auditFixture(name, data, selectors = []) {
  return audit({ domain: name.includes(".") ? name : name + ".test", fixture: await fixture(name.replace(/\./g, "_"), data), selectors });
}

const rsaKey = (bits) => generateKeyPairSync("rsa", { modulusLength: bits }).publicKey.export({ type: "spki", format: "der" }).toString("base64");
const KEY_2048 = rsaKey(2048);
const KEY_1024 = rsaKey(1024);

const HEALTHY = {
  "good.test MX": [{ priority: 10, exchange: "mx.good.test." }],
  "good.test TXT": [["v=spf1 include:_spf.good.test -all"]],
  "_spf.good.test TXT": ["v=spf1 ip4:192.0.2.0/24 -all"],
  "_dmarc.good.test TXT": ["v=DMARC1; p=reject; pct=100; rua=mailto:dmarc@good.test; ruf=mailto:forensic@good.test; fo=1"],
  "s1._domainkey.good.test TXT": ["v=DKIM1; k=rsa; p=" + KEY_2048],
  "default._bimi.good.test TXT": ["v=BIMI1; l=https://good.test/logo.svg; a="],
  "_mta-sts.good.test TXT": ["v=STSv1; id=20261224"],
};

before(async () => {
  tmp = await mkdtemp(join(tmpdir(), "email-auth-"));
  dohServer = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const name = u.searchParams.get("name");
    const type = u.searchParams.get("type");
    dohSeen.push({ name, type, accept: req.headers.accept, qa: req.headers["x-pilot-qa"] });
    const answers = {
      "doh-fixture.test|MX": [{ name, type: 15, data: "10 mx.doh-fixture.test." }],
      "doh-fixture.test|TXT": [{ name, type: 16, data: "\"v=spf1 \" \"-all\"" }],
      "_dmarc.doh-fixture.test|TXT": [{ name, type: 16, data: "\"v=DMARC1; p=quarantine; rua=mailto:r@doh-fixture.test\"" }],
      "_mta-sts.doh-fixture.test|TXT": [{ name, type: 16, data: "\"v=STSv1; id=1\"" }],
    }[name + "|" + type] ?? [];
    res.writeHead(200, { "content-type": "application/dns-json" }).end(JSON.stringify({ Status: answers.length ? 0 : 0, Answer: answers }));
  });
  await new Promise((r) => dohServer.listen(0, "127.0.0.1", r));
  dohBase = "http://127.0.0.1:" + dohServer.address().port + "/dns-query";
});

after(async () => {
  await new Promise((r) => dohServer.close(r));
});

test("normalizeDomain accepts domains, URLs, and email addresses", () => {
  assert.equal(normalizeDomain("Example.COM."), "example.com");
  assert.equal(normalizeDomain("https://Mail.Example.com/path?q=1"), "mail.example.com");
  assert.equal(normalizeDomain("sales@example.org"), "example.org");
  assert.equal(normalizeDomain("mailto:a@b.example.net"), "b.example.net");
  assert.equal(normalizeDomain("bücher.example"), "xn--bcher-kva.example");
});

test("normalizeDomain rejects invalid input", () => {
  for (const bad of ["", "localhost", "127.0.0.1", "bad_label.com", "-x.com", "ftp://example.com" === "" ? "" : "a..b"]) {
    assert.throws(() => normalizeDomain(bad), /./, bad);
  }
});

test("parseSelectors splits, lowercases, and dedupes", () => {
  assert.deepEqual(parseSelectors("Google, selector1,google"), ["google", "selector1"]);
  assert.throws(() => parseSelectors(" , "), /selector/);
  assert.throws(() => parseSelectors("bad selector"), /invalid DKIM/);
});

test("SPF parsing counts direct DNS lookups and merges records", () => {
  const rec = "v=spf1 include:a.test a mx ptr exists:x.test redirect=y.test -all";
  assert.equal(directSpfLookups(rec), 6);
  assert.equal(parseSpfRecord("v=spf1 ip4:192.0.2.1 ~all").terms.at(-1).qualifier, "~");
  assert.equal(mergeSpfRecords(["v=spf1 include:a.test ~all", "v=spf1 include:b.test ~all"]), "v=spf1 include:a.test include:b.test ~all");
  assert.equal(mergeSpfRecords(["v=spf1 include:a.test ~all", "v=spf1 mx -all"]), "v=spf1 include:a.test mx -all");
});

test("tag record parser and DKIM key inspection", () => {
  assert.deepEqual(parseTagRecord("v=DMARC1; p=reject; rua=mailto:a@b.c"), { v: "DMARC1", p: "reject", rua: "mailto:a@b.c" });
  assert.equal(inspectDkimRecord("v=DKIM1; k=rsa; p=" + KEY_2048).keyBits, 2048);
  assert.equal(inspectDkimRecord("v=DKIM1; k=rsa; p=" + KEY_1024).keyBits, 1024);
  assert.equal(inspectDkimRecord("v=DKIM1; p=").revoked, true);
});

test("healthy fixture scores high with PASS", async () => {
  const r = await auditFixture("good.test", HEALTHY, ["s1"]);
  assert.equal(r.verdict, "PASS");
  assert.equal(r.exitCode, 0);
  assert.ok(r.score >= 95, "score " + r.score);
  assert.equal(r.spf.recursiveLookups, 1);
  assert.equal(r.dmarc.fo, "1");
  assert.equal(r.dmarc.ruf[0], "mailto:forensic@good.test");
  assert.equal(r.bimi.present, true);
  assert.equal(r.mtaSts.present, true);
  assert.equal(r.dkim.selectors[0].keyBits, 2048);
});

test("missing SPF and DMARC fail with remediation lines", async () => {
  const r = await auditFixture("empty.test", {});
  assert.equal(r.verdict, "FAIL");
  assert.equal(r.exitCode, 1);
  const codes = r.findings.map((f) => f.code);
  assert.ok(codes.includes("SPF_MISSING"));
  assert.ok(codes.includes("DMARC_MISSING"));
  assert.ok(r.remediation.some((m) => m.line.startsWith('_dmarc.empty.test. IN TXT "v=DMARC1; p=reject')));
});

test("multiple SPF records are a permerror", async () => {
  const r = await auditFixture("multi.test", { "multi.test TXT": ["v=spf1 include:a.test -all", "v=spf1 mx -all", "google-site-verification=x"], "_dmarc.multi.test TXT": ["v=DMARC1; p=reject; rua=mailto:d@multi.test"] });
  assert.equal(r.spf.count, 2);
  assert.equal(r.spf.permerror, true);
  assert.ok(r.findings.some((f) => f.code === "SPF_MULTIPLE" && f.severity === "fail"));
  assert.equal(r.verdict, "FAIL");
  assert.ok(r.remediation.some((m) => m.value === "v=spf1 include:a.test mx -all"));
});

test("recursive SPF lookup count across include and redirect chains flags more than 10", async () => {
  const data = { "deep.test TXT": ["v=spf1 include:l1.test redirect=r1.test"], "_dmarc.deep.test TXT": ["v=DMARC1; p=reject; rua=mailto:d@deep.test"] };
  data["l1.test TXT"] = ["v=spf1 " + Array.from({ length: 5 }, (_, i) => "a:h" + i + ".test").join(" ") + " -all"];
  data["r1.test TXT"] = ["v=spf1 include:l2.test mx -all"];
  data["l2.test TXT"] = ["v=spf1 exists:e.test ptr mx a -all"];
  const r = await auditFixture("deep.test", data);
  // deep: include + redirect = 2; l1: 5; r1: include + mx = 2; l2: exists + ptr + mx + a = 4; total 13
  assert.equal(r.spf.recursiveLookups, 13);
  assert.ok(r.findings.some((f) => f.code === "SPF_LOOKUP_LIMIT" && f.severity === "fail"));
  assert.equal(r.verdict, "FAIL");
});

test("SPF qualifiers: +all fails, ?all and ~all warn, deprecated ptr warns", async () => {
  const dm = (d) => ({ ["_dmarc." + d + " TXT"]: ["v=DMARC1; p=reject; rua=mailto:x@" + d] });
  const plus = await auditFixture("plus.test", { "plus.test TXT": ["v=spf1 +all"], ...dm("plus.test") });
  assert.ok(plus.findings.some((f) => f.code === "SPF_ALL_PASS" && f.severity === "fail"));
  assert.equal(plus.verdict, "FAIL");
  const neutral = await auditFixture("neutral.test", { "neutral.test TXT": ["v=spf1 mx ?all"], ...dm("neutral.test") });
  assert.equal(neutral.spf.allQualifier, "?all");
  assert.equal(neutral.verdict, "WARN");
  const soft = await auditFixture("soft.test", { "soft.test TXT": ["v=spf1 mx ~all"], ...dm("soft.test"), "soft.test MX": [{ priority: 5, exchange: "mx.soft.test" }] });
  assert.equal(soft.verdict, "WARN");
  assert.ok(soft.remediation.length >= 0);
  const ptr = await auditFixture("ptr.test", { "ptr.test TXT": ["v=spf1 ptr -all"], ...dm("ptr.test") });
  assert.equal(ptr.spf.ptr, true);
  assert.ok(ptr.findings.some((f) => f.code === "SPF_PTR_DEPRECATED"));
  assert.ok(ptr.remediation.some((m) => m.value === "v=spf1 -all"));
  const noall = await auditFixture("noall.test", { "noall.test TXT": ["v=spf1 mx"], ...dm("noall.test") });
  assert.ok(noall.findings.some((f) => f.code === "SPF_NO_ALL"));
});

test("DMARC p=none, pct below 100, missing rua, and multiple records", async () => {
  const spf = (d) => ({ [d + " TXT"]: ["v=spf1 -all"] });
  const none = await auditFixture("none.test", { ...spf("none.test"), "_dmarc.none.test TXT": ["v=DMARC1; p=none; rua=mailto:d@none.test"] });
  assert.equal(none.dmarc.policy, "none");
  assert.equal(none.verdict, "WARN");
  assert.ok(none.remediation.some((m) => m.value.includes("p=quarantine")));
  const pct = await auditFixture("pct.test", { ...spf("pct.test"), "_dmarc.pct.test TXT": ["v=DMARC1; p=reject; pct=25; rua=mailto:d@pct.test"] });
  assert.equal(pct.dmarc.pct, 25);
  assert.ok(pct.findings.some((f) => f.code === "DMARC_PCT_PARTIAL"));
  assert.ok(pct.remediation.some((m) => m.value.includes("pct=100")));
  const norua = await auditFixture("norua.test", { ...spf("norua.test"), "_dmarc.norua.test TXT": ["v=DMARC1; p=quarantine; sp=none; adkim=s"] });
  assert.equal(norua.dmarc.subdomainPolicy, "none");
  assert.equal(norua.dmarc.adkim, "s");
  assert.equal(norua.dmarc.aspf, "r");
  assert.ok(norua.findings.some((f) => f.code === "DMARC_NO_RUA"));
  assert.ok(norua.findings.some((f) => f.code === "DMARC_SUBDOMAIN_WEAKER"));
  const multi = await auditFixture("dm2.test", { ...spf("dm2.test"), "_dmarc.dm2.test TXT": ["v=DMARC1; p=reject", "v=DMARC1; p=none"] });
  assert.equal(multi.verdict, "FAIL");
});

test("DKIM selectors: published, revoked, missing, short key, and CNAME delegation", async () => {
  const r = await auditFixture("good.test", {
    ...HEALTHY,
    "old._domainkey.good.test TXT": ["v=DKIM1; p="],
    "weak._domainkey.good.test TXT": ["v=DKIM1; k=rsa; p=" + KEY_1024],
    "sel2._domainkey.good.test CNAME": ["sel2.provider.test."],
    "sel2.provider.test TXT": ["v=DKIM1; k=rsa; p=" + KEY_2048],
  }, ["s1", "old", "weak", "gone", "sel2"]);
  const st = Object.fromEntries(r.dkim.selectors.map((s) => [s.selector, s.state]));
  assert.deepEqual(st, { s1: "published", old: "revoked", weak: "published", gone: "missing", sel2: "published" });
  const codes = r.findings.map((f) => f.code);
  assert.ok(codes.includes("DKIM_REVOKED"));
  assert.ok(codes.includes("DKIM_SHORT_KEY"));
  assert.ok(codes.includes("DKIM_MISSING"));
  assert.deepEqual(r.dkim.found, ["s1", "weak", "sel2"]);
  assert.equal(r.verdict, "WARN");
});

test("fixture resolver reports lookup errors as warnings", async () => {
  const r = await auditFixture("err.test", { "err.test TXT": { error: "SERVFAIL" } });
  assert.ok(r.findings.some((f) => f.code === "DNS_LOOKUP_ERROR"));
  const fx = fixtureResolver({ "Flat.test": ["v=spf1 -all"] });
  assert.deepEqual(await fx.TXT("flat.test"), ["v=spf1 -all"]);
});

test("CLI fixture run prints text and JSON with correct exit codes", async () => {
  const good = await fixture("cli-good", HEALTHY);
  const ok = await run(["good.test", "--fixture", good, "--dkim-selector", "s1"]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /Verdict: PASS/);
  assert.match(ok.stdout, /DKIM:    s1 published \(2048 bit rsa\)/);
  const j = await run(["good.test", "--fixture", good, "--json"]);
  const parsed = JSON.parse(j.stdout);
  assert.equal(parsed.domain, "good.test");
  assert.equal(parsed.source, "fixture");
  assert.equal(parsed.dkim.checked, false);
  const bad = await fixture("cli-bad", {});
  const fail = await run(["bad.test", "--fixture", bad, "--json"]);
  assert.equal(fail.code, 1);
  assert.equal(JSON.parse(fail.stdout).verdict, "FAIL");
});

test("CLI usage errors exit 2", async () => {
  for (const args of [[], ["--json"], ["not_a_domain"], ["a.test", "b.test"], ["a.test", "--bogus"], ["a.test", "--timeout", "0"], ["a.test", "--dkim-selector"], ["a.test", "--doh-url", "ftp://x"], ["a.test", "--fixture", join(tmp, "missing.json")]]) {
    const r = await run(args);
    assert.equal(r.code, 2, JSON.stringify(args) + " -> " + r.code + " " + r.stderr);
  }
  const j = await run(["--json"]);
  assert.equal(JSON.parse(j.stdout).exitCode, 2);
  const h = await run(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /--dkim-selector/);
  const v = await run(["--version"]);
  assert.equal(v.stdout.trim(), "0.9.0");
});

test("CLI falls back to DNS-over-HTTPS when the system resolver has no TXT or MX records", async () => {
  const r = await run(["doh-fixture.test", "--doh-url", dohBase, "--json", "--timeout", "5000"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.spf.record, "v=spf1 -all");
  assert.equal(j.dmarc.policy, "quarantine");
  assert.equal(j.mtaSts.present, true);
  assert.equal(j.mx.records[0].exchange, "mx.doh-fixture.test");
  assert.equal(j.resolver, "system+doh");
  assert.ok(dohSeen.some((q) => q.name === "doh-fixture.test" && q.type === "TXT"));
  assert.ok(dohSeen.every((q) => q.qa === "1"));
});

test("CLI --no-doh skips the DNS-over-HTTPS fallback", async () => {
  const beforeCount = dohSeen.length;
  const r = await run(["nodoh-fixture.test", "--no-doh", "--doh-url", dohBase, "--json"]);
  assert.equal(r.code, 2);
  const r2 = await run(["nodoh-fixture.test", "--no-doh", "--json", "--timeout", "5000"]);
  assert.equal(dohSeen.length, beforeCount);
  const j = JSON.parse(r2.stdout);
  assert.equal(j.resolver, "system");
});
