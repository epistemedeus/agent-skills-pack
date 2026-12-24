import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const CLI = path.join(root, "cli.mjs");
const FIXTURE = path.join(here, "fixtures", "board.json");
const NOW = "2026-12-24T12:00:00.000Z";

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: root });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

let server;
let base;
const requests = [];

before(async () => {
  const board = await readFile(FIXTURE, "utf8");
  const parsed = JSON.parse(board);
  server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    const u = new URL(req.url, "http://localhost");
    if (u.pathname === "/api/competitions") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(board);
    } else if (u.pathname === "/paged") {
      // Two pages joined by next_cursor.
      if (u.searchParams.get("cursor") === "p2") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: parsed.items.slice(4), next_cursor: null }));
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ competitions: parsed.items.slice(0, 4), next_cursor: "p2" }));
      }
    } else if (u.pathname === "/board.html") {
      const nextData = JSON.stringify({ props: { pageProps: { competitions: parsed.items } } });
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><script id="__NEXT_DATA__" type="application/json">${nextData}</script></head><body>board</body></html>`);
    } else if (u.pathname === "/empty.html") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><html><body>nothing here</body></html>");
    } else {
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((r) => server.close(r)));

test("(1) ranks high-EV low-submission competitions above crowded and high-fee ones, drops expired and closed, exit 0", async () => {
  const r = await run(["scan", "--fixture", FIXTURE, "--now", NOW, "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.ok, true);
  assert.deepEqual(rep.picks.map((p) => p.id), ["gem-low-subs", "basic-gate-fee", "big-pot-fee-strict", "crowded-free"]);
  assert.deepEqual(rep.picks.map((p) => p.rank), [1, 2, 3, 4]);
  assert.equal(rep.counts.fetched, 7);
  assert.equal(rep.counts.open, 4);
  assert.equal(rep.counts.closedOrExpired, 3);
  for (const p of rep.picks) {
    assert.equal(p.status, "open");
    assert.ok(p.hoursLeft > 0);
  }
  assert.equal(rep.picks[0].url, "https://make.fun/bounty/gem-low-subs");
  assert.equal(rep.picks[0].hoursLeft, 48);
});

test("(1b) live JSON API mock over HTTP GET", async () => {
  requests.length = 0;
  const r = await run(["scan", "--url", `${base}/api/competitions`, "--now", NOW, "--json", "--top", "2"]);
  assert.equal(r.code, 0, r.stderr);
  const rep = JSON.parse(r.stdout);
  assert.deepEqual(rep.picks.map((p) => p.id), ["gem-low-subs", "basic-gate-fee"]);
  assert.equal(rep.source.type, "url");
  assert.ok(requests.length >= 1);
  assert.ok(requests.every((q) => q.method === "GET"));
});

test("(1c) HTML __NEXT_DATA__ fallback and cursor pagination", async () => {
  const html = await run(["scan", "--url", `${base}/board.html`, "--now", NOW, "--json"]);
  assert.equal(html.code, 0, html.stderr);
  const hrep = JSON.parse(html.stdout);
  assert.equal(hrep.source.kind, "html");
  assert.deepEqual(hrep.picks.map((p) => p.id), ["gem-low-subs", "basic-gate-fee", "big-pot-fee-strict", "crowded-free"]);

  const paged = await run(["scan", "--url", `${base}/paged`, "--now", NOW, "--json"]);
  assert.equal(paged.code, 0, paged.stderr);
  const prep = JSON.parse(paged.stdout);
  assert.equal(prep.source.pages, 2);
  assert.equal(prep.counts.fetched, 7);
  assert.deepEqual(prep.picks.map((p) => p.id), ["gem-low-subs", "basic-gate-fee", "big-pot-fee-strict", "crowded-free"]);
});

test("(2) gate multiplier and entry fee subtraction are exact to the cent", async () => {
  const r = await run(["scan", "--fixture", FIXTURE, "--now", NOW, "--json"]);
  const byId = Object.fromEntries(JSON.parse(r.stdout).picks.map((p) => [p.id, p]));

  // none gate, free entry: 40 / max(1, 1 + 1) = 20.00
  const gem = byId["gem-low-subs"];
  assert.equal(gem.effectiveCompetitors, 2);
  assert.equal(gem.gateMultiplier, 1);
  assert.equal(gem.transcriptGate, "none");
  assert.equal(gem.netEv, 20);
  assert.equal(gem.roiPct, null);

  // strict gate 0.65, fee 5.00: 250 / 10 * 0.65 - 5 = 11.25
  const strict = byId["big-pot-fee-strict"];
  assert.equal(strict.transcriptGate, "strict");
  assert.equal(strict.gateMultiplier, 0.65);
  assert.equal(strict.rawShare, 25);
  assert.equal(strict.netEv, 11.25);
  assert.equal(strict.roiPct, 225);

  // basic gate inferred from transcript deliverable, fee 1.50: 90 / 5 * 0.85 - 1.50 = 13.80
  const basic = byId["basic-gate-fee"];
  assert.equal(basic.transcriptGate, "basic");
  assert.equal(basic.gateMultiplier, 0.85);
  assert.equal(basic.netEv, 13.8);
  assert.equal(basic.roiPct, 920);

  // crowded: 100 / 200 = 0.50
  assert.equal(byId["crowded-free"].netEv, 0.5);
});

test("(3) --min-ev filtering to an empty set exits 1", async () => {
  const r = await run(["scan", "--fixture", FIXTURE, "--now", NOW, "--min-ev", "1000", "--json"]);
  assert.equal(r.code, 1);
  const rep = JSON.parse(r.stdout);
  assert.equal(rep.ok, false);
  assert.equal(rep.picks.length, 0);
  assert.equal(rep.counts.qualified, 0);

  const some = await run(["scan", "--fixture", FIXTURE, "--now", NOW, "--min-ev", "12", "--json"]);
  assert.equal(some.code, 0);
  assert.deepEqual(JSON.parse(some.stdout).picks.map((p) => p.id), ["gem-low-subs", "basic-gate-fee"]);

  const md = await run(["scan", "--fixture", FIXTURE, "--now", NOW, "--min-ev", "1000"]);
  assert.equal(md.code, 1);
  assert.match(md.stdout, /No qualifying open competitions/);
});

test("(4) --max-fee filtering", async () => {
  const free = await run(["scan", "--fixture", FIXTURE, "--now", NOW, "--max-fee", "0", "--json"]);
  assert.equal(free.code, 0);
  assert.deepEqual(JSON.parse(free.stdout).picks.map((p) => p.id), ["gem-low-subs", "crowded-free"]);

  const low = await run(["scan", "--fixture", FIXTURE, "--now", NOW, "--max-fee", "1.50", "--json"]);
  assert.equal(low.code, 0);
  assert.deepEqual(JSON.parse(low.stdout).picks.map((p) => p.id), ["gem-low-subs", "basic-gate-fee", "crowded-free"]);

  const none = await run(["scan", "--fixture", FIXTURE, "--now", NOW, "--max-fee", "1.50", "--min-ev", "25", "--json"]);
  assert.equal(none.code, 1);
});

test("(5) Markdown and JSON formats, --top, --help, --version, usage errors exit 2", async () => {
  const md = await run(["scan", "--fixture", FIXTURE, "--now", NOW, "--format", "markdown", "--top", "2"]);
  assert.equal(md.code, 0, md.stderr);
  assert.match(md.stdout, /^\| Rank \| Competition \| Pot \(USD\) \| Subs \| Fee \(USD\) \| Gate \| Hours Left \| Net EV \(USD\) \|$/m);
  const rows = md.stdout.split("\n").filter((l) => /^\| \d+ \|/.test(l));
  assert.equal(rows.length, 2);
  assert.match(rows[0], /^\| 1 \| \[Small field exact solver\]\(https:\/\/make\.fun\/bounty\/gem-low-subs\) \| 40\.00 \| 1 \| 0\.00 \| none \| 48\.00 \| 20\.00 \|$/);

  const js = await run(["--fixture", FIXTURE, "--now", NOW, "--format", "json"]);
  assert.equal(js.code, 0, js.stderr);
  const rep = JSON.parse(js.stdout);
  for (const k of ["ok", "source", "now", "currency", "filters", "model", "counts", "picks"]) assert.ok(k in rep, k);
  assert.equal(rep.currency, "USD");
  assert.equal(rep.now, NOW);
  for (const k of ["rank", "id", "title", "url", "pot", "submissions", "entryFee", "transcriptGate", "deadline", "hoursLeft", "effectiveCompetitors", "rawShare", "gateMultiplier", "netEv", "roiPct"]) {
    assert.ok(k in rep.picks[0], k);
  }

  const help = await run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage:/);
  assert.match(help.stdout, /--min-ev/);

  const ver = await run(["--version"]);
  assert.equal(ver.code, 0);
  assert.equal(ver.stdout.trim(), "1.0.0");

  for (const bad of [["--bogus"], ["scan", "--top", "0"], ["scan", "--min-ev", "abc"], ["scan", "--now", "yesterday"], ["scan", "--format", "xml"], ["scan", "--fixture"], ["dance"], ["scan", "--url", base, "--fixture", FIXTURE]]) {
    const r = await run(bad);
    assert.equal(r.code, 2, `${bad.join(" ")} -> ${r.code}`);
  }
});

test("(5b) runtime errors exit 2: missing fixture, HTTP 404, HTML without board data", async () => {
  const missing = await run(["scan", "--fixture", path.join(here, "fixtures", "nope.json"), "--json"]);
  assert.equal(missing.code, 2);
  assert.equal(JSON.parse(missing.stdout).ok, false);

  const nf = await run(["scan", "--url", `${base}/missing`]);
  assert.equal(nf.code, 2);
  assert.match(nf.stderr, /HTTP 404/);

  const empty = await run(["scan", "--url", `${base}/empty.html`]);
  assert.equal(empty.code, 2);
});

test("package metadata: zero dependencies, node >= 22", async () => {
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  assert.equal(pkg.name, "makefun-ev-scanner");
  assert.equal(pkg.type, "module");
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.equal(pkg.engines.node, ">=22.0.0");
});
