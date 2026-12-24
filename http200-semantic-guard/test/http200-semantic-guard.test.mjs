import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { analyze, similarity, sameCurrency } from "../lib.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");
let dir;
let server;
let base;

function run(args, stdinText) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (stdinText !== undefined) child.stdin.end(stdinText);
    else child.stdin.end();
  });
}

async function fixture(name, data) {
  const p = join(dir, name);
  await writeFile(p, typeof data === "string" ? data : JSON.stringify(data, null, 2));
  return p;
}

const goodUser = {
  status: "ok",
  user: { id: "usr_123", name: "Ada" },
  total_amount: 42.5,
  user_id: "usr_123",
  currency: "USD",
  created_at: "2026-12-24T00:00:00Z",
};

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "h2sg-"));
  server = createServer((req, res) => {
    if (req.url === "/login") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!DOCTYPE html><html><head><title>Sign in</title></head><body><form>Please log in</form></body></html>");
    } else if (req.url === "/soft") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "user not found" }));
    } else if (req.url === "/good") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(goodUser));
    } else {
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await rm(dir, { recursive: true, force: true });
});

test("1. clean matching payload exits 0", async () => {
  const input = await fixture("good.json", goodUser);
  const contract = await fixture("good.contract.json", {
    entity: [{ path: "user.id", equals: "usr_123" }],
    requiredFields: ["user.id", "total_amount", "currency", { path: "user_id", type: "string" }],
    numeric: [{ path: "total_amount", min: 0, max: 1000, unit: "dollars", currencyPath: "currency", expectedCurrency: "USD" }],
  });
  const baseline = await fixture("good.baseline.json", goodUser);
  const r = await run(["check", "--input", input, "--contract", contract, "--baseline", baseline, "--expect", "user.id=usr_123", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.status, "clean");
  assert.deepEqual(report.findings, []);

  const viaUrl = await run(["check", "--url", base + "/good", "--expect", "user.id=usr_123", "--json"]);
  assert.equal(viaUrl.code, 0, viaUrl.stdout + viaUrl.stderr);
  assert.equal(JSON.parse(viaUrl.stdout).httpStatus, 200);
});

test("2. wrong-entity ID mismatch exits 1 with SEM-ENTITY", async () => {
  const input = await fixture("wrong.json", { ...goodUser, user: { id: "usr_999", name: "Grace" } });
  const r = await run(["check", "--input", input, "--expect", "user.id=usr_123", "--json"]);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.ok, false);
  const f = report.findings.find((x) => x.id === "SEM-ENTITY");
  assert.ok(f, "expected SEM-ENTITY finding");
  assert.equal(f.path, "user.id");
  assert.equal(f.expected, "usr_123");
  assert.equal(f.actual, "usr_999");

  const contract = await fixture("wrong.contract.json", {
    entity: [
      { path: "user.id", oneOf: ["usr_123", "usr_124"] },
      { path: "tenant", regex: "^tnt_" },
    ],
  });
  const input2 = await fixture("wrong2.json", { ...goodUser, user: { id: "usr_999", name: "Grace" }, tenant: "other" });
  const r2 = await run(["check", "--input", input2, "--contract", contract, "--json"]);
  assert.equal(r2.code, 1);
  const ids = JSON.parse(r2.stdout).findings.filter((x) => x.id === "SEM-ENTITY").map((x) => x.path).sort();
  assert.deepEqual(ids, ["tenant", "user.id"]);
});

test("3. 100x unit drift and currency flip against baseline exits 1 with SEM-UNIT", async () => {
  const baseline = await fixture("unit.baseline.json", { invoice_id: "inv_1", amount: 425.0, currency: "USD" });
  const input = await fixture("unit.json", { invoice_id: "inv_1", amount: 42500, currency: "USDC" });
  const r = await run(["check", "--input", input, "--baseline", baseline, "--json"]);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const report = JSON.parse(r.stdout);
  const unit = report.findings.filter((x) => x.id === "SEM-UNIT");
  const drift = unit.find((x) => x.path === "amount");
  assert.ok(drift, "expected amount drift");
  assert.equal(drift.expected, 425);
  assert.equal(drift.actual, 42500);
  assert.match(drift.message, /100x/);
  assert.match(drift.message, /cents/);
  const flip = unit.find((x) => x.path === "currency");
  assert.ok(flip, "expected currency flip");
  assert.equal(flip.expected, "USD");
  assert.equal(flip.actual, "USDC");

  // 1000x ms vs s drift, and contract max bound.
  const b2 = await fixture("ms.baseline.json", { latency: 1.5 });
  const i2 = await fixture("ms.json", { latency: 1500 });
  const r2 = await run(["check", "--input", i2, "--baseline", b2, "--json"]);
  assert.equal(r2.code, 1);
  assert.match(JSON.parse(r2.stdout).findings.find((x) => x.path === "latency").message, /1000x/);

  const c3 = await fixture("max.contract.json", { numeric: [{ path: "amount", max: 1000, unit: "dollars" }] });
  const i3 = await fixture("max.json", { amount: 42500 });
  const r3 = await run(["check", "--input", i3, "--contract", c3, "--json"]);
  assert.equal(r3.code, 1);
  assert.ok(JSON.parse(r3.stdout).findings.some((x) => x.id === "SEM-UNIT" && x.path === "amount"));

  // Small legitimate change stays clean.
  const i4 = await fixture("small.json", { invoice_id: "inv_1", amount: 430.0, currency: "USD" });
  const r4 = await run(["check", "--input", i4, "--baseline", baseline, "--json"]);
  assert.equal(r4.code, 0, r4.stdout);
});

test("3b. USD, USDC, XNO, and sats stay strictly separate", () => {
  const codes = ["USD", "USDC", "XNO", "sats"];
  for (const a of codes) for (const b of codes) assert.equal(sameCurrency(a, b), a === b, a + " vs " + b);
  assert.equal(sameCurrency("usd", "USD"), true);
  for (const [from, to] of [["USD", "USDC"], ["XNO", "sats"], ["USDC", "USD"], ["sats", "XNO"]]) {
    const rep = analyze({ balance: 10, currency: to }, { baseline: { balance: 10, currency: from } });
    assert.equal(rep.ok, false, from + " -> " + to);
    assert.ok(rep.findings.some((f) => f.id === "SEM-UNIT" && f.expected === from && f.actual === to));
  }
});

test("4. renamed fields exit 1 with SEM-RENAME", async () => {
  const baseline = await fixture("rename.baseline.json", goodUser);
  const renamed = { ...goodUser, totalAmount: 42.5, account_id: "usr_123" };
  delete renamed.total_amount;
  delete renamed.user_id;
  const input = await fixture("rename.json", renamed);
  const r = await run(["check", "--input", input, "--baseline", baseline, "--json"]);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const renames = JSON.parse(r.stdout).findings.filter((x) => x.id === "SEM-RENAME");
  const map = Object.fromEntries(renames.map((f) => [f.expected, f.actual]));
  assert.equal(map.total_amount, "totalAmount");
  assert.equal(map.user_id, "account_id");

  // Contract requiredFields without a baseline also names the likely rename.
  const contract = await fixture("rename.contract.json", { requiredFields: ["total_amount", "user_id"] });
  const r2 = await run(["check", "--input", input, "--contract", contract, "--json"]);
  assert.equal(r2.code, 1);
  const m2 = Object.fromEntries(JSON.parse(r2.stdout).findings.filter((x) => x.id === "SEM-RENAME").map((f) => [f.expected, f.actual]));
  assert.equal(m2.total_amount, "totalAmount");
  assert.equal(m2.user_id, "account_id");

  assert.equal(similarity("total_amount", "total-amount"), 1);
});

test("4b. missing field and type change exit 1 with SEM-MISSING and SEM-TYPE", async () => {
  const baseline = await fixture("schema.baseline.json", { id: "a", count: 3, tags: ["x"] });
  const input = await fixture("schema.json", { id: "a", count: "3", tags: null });
  const r = await run(["check", "--input", input, "--baseline", baseline, "--json"]);
  assert.equal(r.code, 1);
  const types = JSON.parse(r.stdout).findings.filter((x) => x.id === "SEM-TYPE").map((x) => x.path).sort();
  assert.deepEqual(types, ["count", "tags"]);

  const input2 = await fixture("missing.json", { id: "a", count: 3 });
  const r2 = await run(["check", "--input", input2, "--baseline", baseline, "--json"]);
  assert.equal(r2.code, 1);
  assert.ok(JSON.parse(r2.stdout).findings.some((x) => x.id === "SEM-MISSING" && x.path === "tags"));
});

test("5. soft-error HTML or { ok: false } under HTTP 200 exits 1 with SEM-200-ERR", async () => {
  const html = await run(["check", "--url", base + "/login", "--json"]);
  assert.equal(html.code, 1, html.stdout + html.stderr);
  const hr = JSON.parse(html.stdout);
  assert.equal(hr.httpStatus, 200);
  assert.ok(hr.findings.some((x) => x.id === "SEM-200-ERR" && /HTML/.test(x.message)));

  const soft = await run(["check", "--url", base + "/soft", "--json"]);
  assert.equal(soft.code, 1, soft.stdout + soft.stderr);
  const sr = JSON.parse(soft.stdout);
  assert.equal(sr.httpStatus, 200);
  assert.ok(sr.findings.some((x) => x.id === "SEM-200-ERR" && x.path === "ok"));

  for (const body of [{ success: false }, { status: "error", message: "x" }, { error: "boom" }, { errors: [{ msg: "bad" }] }]) {
    const rep = analyze({ status: 200, headers: { "content-type": "application/json" }, body });
    assert.equal(rep.ok, false, JSON.stringify(body));
    assert.ok(rep.findings.some((x) => x.id === "SEM-200-ERR"), JSON.stringify(body));
  }
  // An error field alongside the expected payload is not a soft error.
  const partial = analyze({ error: "deprecated field", user: { id: "usr_1" } }, { contract: { requiredFields: ["user.id"] } });
  assert.equal(partial.ok, true, JSON.stringify(partial.findings));
});

test("6. --stdin pipe works; --help, --version, and usage errors behave", async () => {
  const clean = await run(["check", "--stdin", "--expect", "user.id=usr_123", "--json"], JSON.stringify(goodUser));
  assert.equal(clean.code, 0, clean.stdout + clean.stderr);
  assert.equal(JSON.parse(clean.stdout).ok, true);

  const piped = await run(["check", "--json"], JSON.stringify({ ok: false }));
  assert.equal(piped.code, 1, piped.stdout + piped.stderr);
  assert.ok(JSON.parse(piped.stdout).findings.some((x) => x.id === "SEM-200-ERR"));

  const bad = await run(["check", "--stdin", "--expect", "user.id=usr_123"], JSON.stringify({ user: { id: "usr_5" } }));
  assert.equal(bad.code, 1);
  assert.match(bad.stdout, /SEM-ENTITY/);

  const help = await run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage:/);
  assert.match(help.stdout, /--expect/);

  const version = await run(["--version"]);
  assert.equal(version.code, 0);
  assert.equal(version.stdout.trim(), "1.0.0");

  const unknown = await run(["check", "--bogus"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown argument/);

  const missingFile = await run(["check", "--input", join(dir, "does-not-exist.json")]);
  assert.equal(missingFile.code, 2);

  const badExpect = await run(["check", "--stdin", "--expect", "novalue"], "{}");
  assert.equal(badExpect.code, 2);

  const badJsonContract = await fixture("bad.contract.json", "{ nope");
  const good = await fixture("good-again.json", goodUser);
  const badContract = await run(["check", "--input", good, "--contract", badJsonContract]);
  assert.equal(badContract.code, 2);
});
