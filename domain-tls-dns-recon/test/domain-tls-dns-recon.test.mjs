// Tests for domain-tls-dns-recon. Local mock RDAP, DNS-over-HTTPS, and TLS servers, no external network.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import tls from "node:tls";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeDomain, parseSpf, parseDmarc, parseRdap, countSpfLookups, rdapQueryUrl, evaluate, dohQuery } from "../lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "cli.mjs");
const DAY = 86_400_000;

let tmp;
let rdapServer, rdapBase;
let dohServer, dohBase;
let tlsGood, tlsGoodPort, tlsSoon, tlsSoonPort, tlsExpired, tlsExpiredPort;
const rdapSeen = [];

function makeCert(name, extra) {
  const key = join(tmp, name + ".key");
  const crt = join(tmp, name + ".crt");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", key, "-out", crt, "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,DNS:good.example", ...extra], { stdio: "ignore" });
  return { key, crt };
}

async function tlsServer(cert) {
  const [key, crt] = await Promise.all([readFile(cert.key), readFile(cert.crt)]);
  const s = tls.createServer({ key, cert: crt }, (sock) => sock.end());
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return s;
}

const iso = (ms) => new Date(ms).toISOString().replace(/[-:T]/g, "").replace(/\.\d{3}Z$/, "Z");

const rdapBody = (domain) => ({
  objectClassName: "domain",
  ldhName: domain.toUpperCase(),
  handle: "12345",
  status: ["client transfer prohibited", "client delete prohibited"],
  events: [
    { eventAction: "registration", eventDate: "2020-01-02T03:04:05Z" },
    { eventAction: "expiration", eventDate: new Date(Date.now() + 400 * DAY).toISOString() },
    { eventAction: "last changed", eventDate: "2026-01-02T03:04:05Z" },
  ],
  entities: [
    { objectClassName: "entity", roles: ["registrar"], publicIds: [{ type: "IANA Registrar ID", identifier: "1861" }], vcardArray: ["vcard", [["version", {}, "text", "4.0"], ["fn", {}, "text", "Porkbun LLC"]]] },
  ],
  nameservers: [{ ldhName: "NS1.EXAMPLE.TEST" }, { ldhName: "NS2.EXAMPLE.TEST" }],
  secureDNS: { delegationSigned: false },
});

before(async () => {
  tmp = await mkdtemp(join(tmpdir(), "dtr-"));
  rdapServer = http.createServer((req, res) => {
    rdapSeen.push({ url: req.url, qa: req.headers["x-pilot-qa"] });
    const m = /^\/domain\/([^/?]+)$/.exec(req.url);
    const d = m ? decodeURIComponent(m[1]) : "";
    if (!m || d.startsWith("missing.")) {
      res.writeHead(404, { "content-type": "application/rdap+json" }).end("{}");
      return;
    }
    if (d.startsWith("broken.")) {
      res.writeHead(500).end("boom");
      return;
    }
    const body = rdapBody(d);
    if (d.startsWith("lapsed.")) body.events[1].eventDate = "2020-01-01T00:00:00Z";
    if (d.startsWith("renew.")) body.events[1].eventDate = new Date(Date.now() + 10 * DAY).toISOString();
    res.writeHead(200, { "content-type": "application/rdap+json" }).end(JSON.stringify(body));
  });
  await new Promise((r) => rdapServer.listen(0, "127.0.0.1", r));
  rdapBase = "http://127.0.0.1:" + rdapServer.address().port;

  dohServer = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const name = u.searchParams.get("name");
    const type = u.searchParams.get("type");
    const answers = {
      "doh.example|AAAA": [],
      "doh.example|NS": [{ name, type: 2, data: "ns1.doh.example." }],
      "doh.example|MX": [{ name, type: 15, data: "10 mx.doh.example." }],
      "doh.example|TXT": [{ name, type: 16, data: "\"v=spf1 \" \"include:_spf.doh.example -all\"" }],
      "_dmarc.doh.example|TXT": [{ name, type: 16, data: "\"v=DMARC1; p=quarantine; rua=mailto:r@doh.example\"" }],
    }[name + "|" + type] ?? [];
    res.writeHead(200, { "content-type": "application/dns-json" }).end(JSON.stringify({ Status: 0, Answer: answers }));
  });
  await new Promise((r) => dohServer.listen(0, "127.0.0.1", r));
  dohBase = "http://127.0.0.1:" + dohServer.address().port + "/dns-query";

  const now = Date.now();
  tlsGood = await tlsServer(makeCert("good", ["-days", "90"]));
  tlsGoodPort = tlsGood.address().port;
  tlsSoon = await tlsServer(makeCert("soon", ["-not_before", iso(now - 10 * DAY), "-not_after", iso(now + 5 * DAY)]));
  tlsSoonPort = tlsSoon.address().port;
  tlsExpired = await tlsServer(makeCert("expired", ["-not_before", "20200101000000Z", "-not_after", "20200201000000Z"]));
  tlsExpiredPort = tlsExpired.address().port;
});

after(async () => {
  for (const s of [rdapServer, dohServer, tlsGood, tlsSoon, tlsExpired].filter(Boolean)) await new Promise((r) => s.close(r));
});

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args]);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function fixture(name, data) {
  const p = join(tmp, name + ".json");
  await writeFile(p, JSON.stringify(data));
  return p;
}

const healthyDns = (domain = "good.example") => ({
  A: ["192.0.2.10"],
  AAAA: ["2001:db8::10"],
  MX: [{ priority: 10, exchange: "mail.good.example" }],
  NS: ["ns1.good.example", "ns2.good.example"],
  TXT: [["v=spf1 include:_spf.good.example -all"]],
  ["_dmarc." + domain + " TXT"]: [["v=DMARC1; p=reject; rua=mailto:d@good.example"]],
});
const healthyTls = () => ({
  ok: true, protocol: "TLSv1.3", cipher: { name: "TLS_AES_256_GCM_SHA384" }, authorized: true, authorizationError: null, hostnameMatches: true,
  certificate: { subject: { CN: "good.example" }, issuer: { O: "Test CA" }, subjectaltname: "DNS:good.example", valid_from: "2026-12-01T00:00:00.000Z", valid_to: "2027-03-01T00:00:00.000Z", daysRemaining: 60, notYetValid: false },
});
const healthyRdap = () => rdapBody("good.example");
const codes = (j) => j.findings.map((f) => f.code);
const finding = (j, code) => j.findings.find((f) => f.code === code);

// ----- unit tests -----

test("normalizeDomain accepts bare domains and URLs and lowercases", () => {
  assert.deepEqual(normalizeDomain("Example.COM"), { domain: "example.com", urlPort: null });
  assert.deepEqual(normalizeDomain("https://Example.com/path?q=1#x"), { domain: "example.com", urlPort: null });
  assert.deepEqual(normalizeDomain("http://example.com:8443/a"), { domain: "example.com", urlPort: 8443 });
  assert.deepEqual(normalizeDomain("example.com:8443"), { domain: "example.com", urlPort: 8443 });
  assert.deepEqual(normalizeDomain("example.com."), { domain: "example.com", urlPort: null });
  assert.equal(normalizeDomain("münchen.de").domain, "xn--mnchen-3ya.de");
});

test("normalizeDomain rejects IPs, bad labels, single labels, and bad schemes", () => {
  for (const bad of ["", "1.2.3.4", "[::1]", "https://127.0.0.1/", "localhost", "-bad.com", "bad_.com", "a..com", "ftp://example.com", "123.456"]) {
    assert.throws(() => normalizeDomain(bad), (e) => e.name === "UsageError", JSON.stringify(bad));
  }
});

test("parseSpf reads terminal policies", () => {
  assert.equal(parseSpf([["v=spf1 -all"]]).policy, "strict");
  assert.equal(parseSpf([["v=spf1 include:a.example ~all"]]).policy, "softfail");
  assert.equal(parseSpf([["v=spf1 ?all"]]).policy, "neutral");
  assert.equal(parseSpf([["v=spf1 +all"]]).policy, "unsafe");
  assert.equal(parseSpf([["v=spf1 all"]]).terminal, "+all");
  assert.equal(parseSpf([["v=spf1 redirect=_spf.example.com"]]).policy, "redirect");
  assert.equal(parseSpf([["v=spf1 ip4:192.0.2.0/24"]]).policy, "implicit-neutral");
  assert.equal(parseSpf([["V=SPF1 -ALL"]]).found, true);
  assert.equal(parseSpf([["google-site-verification=abc"]]).found, false);
  assert.equal(parseSpf([["v=spf10 -all"]]).found, false);
});

test("parseSpf joins chunked TXT strings and counts multiple SPF records", () => {
  const p = parseSpf([["v=spf1 ", "include:_spf.example", ".com -all"], ["other"]]);
  assert.equal(p.record, "v=spf1 include:_spf.example.com -all");
  assert.equal(p.count, 1);
  assert.equal(parseSpf([["v=spf1 -all"], ["v=spf1 ~all"]]).count, 2);
});

test("countSpfLookups counts include, a, mx, ptr, exists, redirect", () => {
  assert.equal(countSpfLookups("v=spf1 -all"), 0);
  assert.equal(countSpfLookups("v=spf1 ip4:192.0.2.1 ip6:2001:db8::/32 include:a.example a mx ptr exists:%{i}.x.example redirect=y.example -all"), 6);
  assert.equal(countSpfLookups("v=spf1 a:mail.example/24 mx:mx.example/24 exp=explain.example -all"), 2);
  const many = "v=spf1 " + Array.from({ length: 11 }, (_, i) => "include:s" + i + ".example").join(" ") + " -all";
  assert.equal(countSpfLookups(many), 11);
});

test("parseDmarc reads p, sp, pct, rua, ruf", () => {
  const d = parseDmarc([["v=DMARC1; p=quarantine; sp=reject; pct=50; rua=mailto:a@example.com, mailto:b@example.com; ruf=mailto:f@example.com; adkim=s"]]);
  assert.equal(d.found, true);
  assert.equal(d.policy, "quarantine");
  assert.equal(d.subdomainPolicy, "reject");
  assert.equal(d.pct, 50);
  assert.deepEqual(d.rua, ["mailto:a@example.com", "mailto:b@example.com"]);
  assert.deepEqual(d.ruf, ["mailto:f@example.com"]);
  assert.equal(d.adkim, "s");
  assert.equal(parseDmarc([["v=DMARC1; p=none;"]]).policy, "none");
  assert.equal(parseDmarc([["v=DMARC1;p=reject;sp=reject;adkim=s;aspf=s"]]).policy, "reject");
  assert.equal(parseDmarc([["something else"]]).found, false);
  assert.equal(parseDmarc([]).found, false);
});

test("parseRdap extracts registrar, dates, status, nameservers", () => {
  const now = Date.parse("2026-12-24T00:00:00Z");
  const r = parseRdap(rdapBody("good.example"), now);
  assert.equal(r.registrar, "Porkbun LLC");
  assert.equal(r.registrarIanaId, "1861");
  assert.equal(r.registration, "2020-01-02T03:04:05Z");
  assert.ok(r.daysToExpiration > 300);
  assert.deepEqual(r.status, ["client transfer prohibited", "client delete prohibited"]);
  assert.deepEqual(r.nameservers, ["ns1.example.test", "ns2.example.test"]);
  assert.equal(r.dnssec, false);
});

test("rdapQueryUrl builds base, /domain, and {domain} forms", () => {
  assert.equal(rdapQueryUrl("https://rdap.org", "example.com"), "https://rdap.org/domain/example.com");
  assert.equal(rdapQueryUrl("https://rdap.org/", "example.com"), "https://rdap.org/domain/example.com");
  assert.equal(rdapQueryUrl("http://127.0.0.1:1/domain", "example.com"), "http://127.0.0.1:1/domain/example.com");
  assert.equal(rdapQueryUrl("http://127.0.0.1:1/q?d={domain}", "example.com"), "http://127.0.0.1:1/q?d=example.com");
});

test("evaluate scores and verdicts", () => {
  assert.deepEqual([evaluate({ minTlsDays: 14 }).score, evaluate({ minTlsDays: 14 }).verdict], [100, "PASS"]);
  const f = evaluate({ tlsResult: { ok: false, error: "ECONNREFUSED" }, minTlsDays: 14 });
  assert.equal(f.verdict, "FAIL");
  assert.equal(f.exitCode, 1);
  assert.equal(f.score, 70);
});

// ----- CLI usage -----

test("CLI --help and --version exit 0", async () => {
  const h = await run(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /domain-tls-dns-recon 1\.0\.0/);
  assert.match(h.stdout, /--min-tls-days/);
  const v = await run(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
});

test("CLI invalid domain, IP, unknown flag, and bad numbers exit 2", async () => {
  for (const args of [[], ["1.2.3.4"], ["localhost"], ["bad_host.com"], ["--bogus", "example.com"], ["example.com", "--port", "abc"], ["example.com", "--port", "70000"], ["example.com", "extra.com"], ["example.com", "--rdap-url", "ftp://x"]]) {
    const r = await run(args);
    assert.equal(r.code, 2, args.join(" ") + " -> " + r.code + " " + r.stderr);
  }
  const j = await run(["1.2.3.4", "--json"]);
  const o = JSON.parse(j.stdout);
  assert.equal(o.verdict, "ERROR");
  assert.equal(o.exitCode, 2);
});

// ----- fixture driven CLI -----

test("healthy fixture gives PASS, score 100, exit 0", async () => {
  const f = await fixture("healthy", { dns: healthyDns(), tls: healthyTls(), rdap: healthyRdap() });
  const r = await run(["https://good.example/path", "--fixture", f, "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, "PASS");
  assert.equal(j.score, 100);
  assert.equal(j.domain, "good.example");
  assert.equal(j.spf.policy, "strict");
  assert.equal(j.dmarc.policy, "reject");
  assert.equal(j.rdap.registrar, "Porkbun LLC");
  assert.equal(j.counts.fail, 0);
  assert.equal(j.counts.warn, 0);
});

test("SPF +all fails with exit 1", async () => {
  const dns = { ...healthyDns(), TXT: [["v=spf1 +all"]] };
  const r = await run(["good.example", "--fixture", await fixture("plusall", { dns, tls: healthyTls(), rdap: healthyRdap() }), "--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, "FAIL");
  assert.equal(finding(j, "SPF_ALL_UNSAFE").severity, "fail");
});

test("multiple SPF records fail as permerror", async () => {
  const dns = { ...healthyDns(), TXT: [["v=spf1 -all"], ["v=spf1 ~all"]] };
  const r = await run(["good.example", "--fixture", await fixture("multispf", { dns, tls: healthyTls(), rdap: healthyRdap() }), "--json"]);
  assert.equal(r.code, 1);
  assert.equal(finding(JSON.parse(r.stdout), "SPF_MULTIPLE").severity, "fail");
});

test("SPF softfail, missing DMARC, and p=none warn with exit 0", async () => {
  const dns = { ...healthyDns(), TXT: [["v=spf1 ~all"]], "_dmarc.good.example TXT": [] };
  let r = await run(["good.example", "--fixture", await fixture("soft", { dns, tls: healthyTls(), rdap: healthyRdap() }), "--json"]);
  assert.equal(r.code, 0);
  let j = JSON.parse(r.stdout);
  assert.equal(j.verdict, "WARN");
  assert.equal(j.score, 80);
  assert.ok(codes(j).includes("SPF_ALL_SOFTFAIL"));
  assert.ok(codes(j).includes("DMARC_MISSING"));
  r = await run(["good.example", "--fixture", await fixture("pnone", { dns: { ...healthyDns(), "_dmarc.good.example TXT": [["v=DMARC1; p=none;"]] }, tls: healthyTls(), rdap: healthyRdap() }), "--json"]);
  j = JSON.parse(r.stdout);
  assert.equal(r.code, 0);
  assert.equal(finding(j, "DMARC_POLICY_NONE").severity, "warn");
});

test("SPF over 10 lookups warns and missing SPF warns", async () => {
  const many = "v=spf1 " + Array.from({ length: 11 }, (_, i) => "include:s" + i + ".example").join(" ") + " -all";
  let r = await run(["good.example", "--fixture", await fixture("many", { dns: { ...healthyDns(), TXT: [[many]] }, tls: healthyTls(), rdap: healthyRdap() }), "--json"]);
  let j = JSON.parse(r.stdout);
  assert.equal(finding(j, "SPF_LOOKUP_LIMIT").severity, "warn");
  assert.equal(j.spf.lookupCount, 11);
  r = await run(["good.example", "--fixture", await fixture("nospf", { dns: { ...healthyDns(), TXT: [] }, tls: healthyTls(), rdap: healthyRdap() }), "--json"]);
  j = JSON.parse(r.stdout);
  assert.equal(r.code, 0);
  assert.equal(finding(j, "SPF_MISSING").severity, "warn");
});

test("no A or AAAA records fails, expired registration fails", async () => {
  let r = await run(["good.example", "--fixture", await fixture("noaddr", { dns: { ...healthyDns(), A: [], AAAA: [] }, tls: healthyTls(), rdap: healthyRdap() }), "--json"]);
  assert.equal(r.code, 1);
  assert.equal(finding(JSON.parse(r.stdout), "DNS_NO_ADDRESS").severity, "fail");
  const rd = healthyRdap();
  rd.events[1].eventDate = "2020-01-01T00:00:00Z";
  r = await run(["good.example", "--fixture", await fixture("lapsed", { dns: healthyDns(), tls: healthyTls(), rdap: rd }), "--json"]);
  assert.equal(r.code, 1);
  assert.equal(finding(JSON.parse(r.stdout), "RDAP_EXPIRED").severity, "fail");
});

test("fixture TLS expired fails, expiring soon warns, unreachable fails", async () => {
  const exp = { ...healthyTls() };
  exp.certificate = { ...exp.certificate, daysRemaining: -3 };
  let r = await run(["good.example", "--fixture", await fixture("tlsexp", { dns: healthyDns(), tls: exp, rdap: healthyRdap() }), "--json"]);
  assert.equal(r.code, 1);
  assert.equal(finding(JSON.parse(r.stdout), "TLS_EXPIRED").severity, "fail");
  const soon = { ...healthyTls() };
  soon.certificate = { ...soon.certificate, daysRemaining: 5 };
  r = await run(["good.example", "--fixture", await fixture("tlssoon", { dns: healthyDns(), tls: soon, rdap: healthyRdap() }), "--json"]);
  assert.equal(r.code, 0);
  assert.equal(finding(JSON.parse(r.stdout), "TLS_EXPIRING_SOON").severity, "warn");
  r = await run(["good.example", "--fixture", await fixture("tlssoon", { dns: healthyDns(), tls: soon, rdap: healthyRdap() }), "--min-tls-days", "3", "--json"]);
  assert.equal(finding(JSON.parse(r.stdout), "TLS_VALIDITY").severity, "pass");
  r = await run(["good.example", "--fixture", await fixture("tlsdown", { dns: healthyDns(), tls: { ok: false, error: "ECONNREFUSED" }, rdap: healthyRdap() }), "--json"]);
  assert.equal(r.code, 1);
  assert.equal(finding(JSON.parse(r.stdout), "TLS_UNREACHABLE").severity, "fail");
});

test("text output lists sections and findings", async () => {
  const f = await fixture("healthy", { dns: healthyDns(), tls: healthyTls(), rdap: healthyRdap() });
  const r = await run(["good.example", "--fixture", f]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /verdict: PASS {3}score: 100\/100/);
  assert.match(r.stdout, /registrar:\s+Porkbun LLC/);
  assert.match(r.stdout, /Findings:/);
});

// ----- local servers -----

test("live TLS against local self-signed server reports cert fields and untrusted warning", async () => {
  const r = await run(["localhost.test", "--port", String(tlsGoodPort), "--connect-host", "127.0.0.1", "--skip-dns", "--skip-rdap", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.tls.ok, true);
  assert.equal(j.tls.certificate.subject.CN, "localhost");
  assert.match(j.tls.certificate.subjectaltname, /DNS:localhost/);
  assert.ok(j.tls.certificate.daysRemaining >= 88 && j.tls.certificate.daysRemaining <= 90);
  assert.match(j.tls.protocol, /^TLSv1\.[23]$/);
  assert.ok(j.tls.cipher.name);
  assert.equal(j.tls.authorized, false);
  assert.equal(j.verdict, "WARN");
  assert.ok(codes(j).includes("TLS_UNTRUSTED"));
});

test("live TLS expiring soon warns, --min-tls-days raises the bar", async () => {
  let r = await run(["localhost.test", "--port", String(tlsSoonPort), "--connect-host", "127.0.0.1", "--skip-dns", "--skip-rdap", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.ok(j.tls.certificate.daysRemaining >= 3 && j.tls.certificate.daysRemaining <= 5);
  assert.equal(finding(j, "TLS_EXPIRING_SOON").severity, "warn");
  r = await run(["localhost.test", "--port", String(tlsGoodPort), "--connect-host", "127.0.0.1", "--skip-dns", "--skip-rdap", "--min-tls-days", "120", "--json"]);
  assert.equal(finding(JSON.parse(r.stdout), "TLS_EXPIRING_SOON").severity, "warn");
});

test("live TLS expired certificate fails with exit 1", async () => {
  const r = await run(["localhost.test", "--port", String(tlsExpiredPort), "--connect-host", "127.0.0.1", "--skip-dns", "--skip-rdap", "--json"]);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, "FAIL");
  assert.ok(j.tls.certificate.daysRemaining < 0);
  assert.equal(finding(j, "TLS_EXPIRED").severity, "fail");
});

test("unreachable TLS port fails with exit 1", async () => {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  const r = await run(["localhost.test", "--port", String(port), "--connect-host", "127.0.0.1", "--skip-dns", "--skip-rdap", "--timeout", "3000", "--json"]);
  assert.equal(r.code, 1);
  assert.equal(finding(JSON.parse(r.stdout), "TLS_UNREACHABLE").severity, "fail");
});

test("mock RDAP server: parses registrar and sends X-Pilot-QA", async () => {
  rdapSeen.length = 0;
  const r = await run(["good.example", "--rdap-url", rdapBase, "--skip-dns", "--skip-tls", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, "PASS");
  assert.equal(j.rdap.registrar, "Porkbun LLC");
  assert.equal(j.rdap.registration, "2020-01-02T03:04:05Z");
  assert.deepEqual(j.rdap.nameservers, ["ns1.example.test", "ns2.example.test"]);
  assert.equal(rdapSeen[0].url, "/domain/good.example");
  assert.equal(rdapSeen[0].qa, "1");
});

test("mock RDAP server: 404 and 500 warn, lapsed fails, renewal soon warns", async () => {
  let r = await run(["missing.example", "--rdap-url", rdapBase, "--skip-dns", "--skip-tls", "--json"]);
  assert.equal(r.code, 0);
  assert.equal(finding(JSON.parse(r.stdout), "RDAP_UNAVAILABLE").severity, "warn");
  r = await run(["broken.example", "--rdap-url", rdapBase, "--skip-dns", "--skip-tls", "--json"]);
  assert.equal(r.code, 0);
  assert.match(JSON.parse(r.stdout).rdap.error, /500/);
  r = await run(["lapsed.example", "--rdap-url", rdapBase, "--skip-dns", "--skip-tls", "--json"]);
  assert.equal(r.code, 1);
  r = await run(["renew.example", "--rdap-url", rdapBase, "--skip-dns", "--skip-tls", "--json"]);
  assert.equal(r.code, 0);
  assert.equal(finding(JSON.parse(r.stdout), "RDAP_EXPIRING_SOON").severity, "warn");
});

test("DNS-over-HTTPS parser reads NS, MX, chunked TXT, and DMARC from the mock endpoint", async () => {
  const ns = await dohQuery("doh.example", "NS", 3000, [dohBase]);
  assert.deepEqual(ns.records, ["ns1.doh.example."]);
  const mx = await dohQuery("doh.example", "MX", 3000, [dohBase]);
  assert.deepEqual(mx.records, [{ priority: 10, exchange: "mx.doh.example." }]);
  const txt = await dohQuery("doh.example", "TXT", 3000, [dohBase]);
  assert.deepEqual(txt.records, [["v=spf1 ", "include:_spf.doh.example -all"]]);
  assert.equal(parseSpf(txt.records).record, "v=spf1 include:_spf.doh.example -all");
  const dm = await dohQuery("_dmarc.doh.example", "TXT", 3000, [dohBase]);
  assert.equal(parseDmarc(dm.records).policy, "quarantine");
  const none = await dohQuery("doh.example", "AAAA", 3000, [dohBase]);
  assert.deepEqual(none.records, []);
  const down = await dohQuery("doh.example", "NS", 1000, ["http://127.0.0.1:9/dns-query"]);
  assert.equal(down.ok, false);
});

test("CLI DNS path with --doh-url completes and reports the DNS source", async () => {
  const r = await run(["doh.example", "--doh-url", dohBase, "--skip-tls", "--skip-rdap", "--json"]);
  const j = JSON.parse(r.stdout);
  assert.ok(["dns-over-https fallback", "system resolver"].includes(j.dns.via));
  if (j.dns.via === "dns-over-https fallback") {
    assert.deepEqual(j.dns.NS, ["ns1.doh.example"]);
    assert.equal(j.spf.record, "v=spf1 include:_spf.doh.example -all");
    assert.equal(j.dmarc.policy, "quarantine");
  }
  assert.ok([0, 1].includes(r.code));
});

test("skip flags mark sections skipped", async () => {
  const r = await run(["good.example", "--skip-dns", "--skip-tls", "--skip-rdap", "--json"]);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.stdout);
  assert.equal(j.dns.skipped, true);
  assert.equal(j.tls.skipped, true);
  assert.equal(j.rdap.skipped, true);
  assert.equal(j.score, 100);
});
