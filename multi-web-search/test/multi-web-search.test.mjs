import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { readFileSync } from "node:fs";
import { parseDdgHtml, unwrapDdgUrl, parseWikiJson, parseHnJson, parseGithubJson, normalizeUrl, mergeResults } from "../lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "cli.mjs");

// ---------- fixtures ----------

const DDG_HTML = `<!DOCTYPE html><html><body>
<div class="result results_links results_links_deep web-result">
  <h2 class="result__title">
    <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fmodelcontextprotocol.io%2F&amp;rut=abc123">Model Context Protocol</a>
  </h2>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fmodelcontextprotocol.io%2F">An open protocol that <b>standardizes</b> how apps provide context to LLMs.</a>
</div>
<div class="result results_links results_links_deep web-result">
  <h2 class="result__title">
    <a rel="nofollow" class="result__a" href="https://en.wikipedia.org/wiki/Model_Context_Protocol">Model Context Protocol - Wikipedia</a>
  </h2>
  <div class="result__snippet">The Model Context Protocol &amp; its design.</div>
</div>
<div class="result results_links results_links_deep web-result">
  <h2 class="result__title">
    <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fgithub.com%2Fmodelcontextprotocol%2Fservers&amp;rut=def">GitHub - modelcontextprotocol/servers</a>
  </h2>
  <a class="result__snippet" href="#">Model Context Protocol <b>Servers</b> repository.</a>
</div>
</body></html>`;

const WIKI_JSON = {
  query: {
    search: [
      { title: "Model Context Protocol", snippet: 'The <span class="searchmatch">Model</span> <span class="searchmatch">Context</span> Protocol &amp; tools' },
      { title: "Large language model", snippet: "A <span class=\"searchmatch\">language</span> model &quot;trained&quot; on text" },
    ],
  },
};

const HN_JSON = {
  hits: [
    { objectID: "42001", title: "Model Context Protocol launch", url: "https://www.anthropic.com/news/model-context-protocol", points: 512, num_comments: 233, author: "alice" },
    { objectID: "42002", title: "Ask HN: MCP in production?", url: null, points: 41, num_comments: 17, author: "bob", story_text: "How do you run <i>MCP</i>?" },
    { objectID: "42003", title: "MCP servers collection", url: "https://github.com/modelcontextprotocol/servers/", points: 90, num_comments: 12, author: "carol" },
  ],
};

const GH_JSON = {
  items: [
    { full_name: "modelcontextprotocol/servers", html_url: "https://github.com/modelcontextprotocol/servers", description: "Model Context Protocol Servers", stargazers_count: 72000, language: "TypeScript" },
    { full_name: "modelcontextprotocol/typescript-sdk", html_url: "https://github.com/modelcontextprotocol/typescript-sdk", description: "The official TypeScript SDK", stargazers_count: 9000, language: "TypeScript" },
    { full_name: "someone/mcp-tools", html_url: "https://github.com/someone/mcp-tools", description: null, stargazers_count: 3, language: null },
  ],
};

// ---------- mock server ----------

let server;
let base;
const state = {};
const seen = [];

function reset() {
  for (const k of Object.keys(state)) delete state[k];
  Object.assign(state, {
    ddg: { status: 200, body: DDG_HTML },
    wiki: { status: 200, body: JSON.stringify(WIKI_JSON) },
    hn: { status: 200, body: JSON.stringify(HN_JSON) },
    github: { status: 200, body: JSON.stringify(GH_JSON) },
  });
  seen.length = 0;
}

before(async () => {
  reset();
  server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const id = { "/ddg": "ddg", "/wiki": "wiki", "/hn": "hn", "/github": "github" }[u.pathname];
    seen.push({ id, path: u.pathname, query: Object.fromEntries(u.searchParams), ua: req.headers["user-agent"] });
    if (!id) {
      res.writeHead(404).end("nope");
      return;
    }
    const s = state[id];
    const send = () => {
      res.writeHead(s.status, { "content-type": id === "ddg" ? "text/html" : "application/json" });
      res.end(s.body);
    };
    if (s.delay) setTimeout(send, s.delay);
    else send();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port;
});

after(() => new Promise((r) => server.close(r)));
beforeEach(() => reset());

function mockEnv(extra = {}) {
  return { ...process.env, MWS_DDG_URL: base + "/ddg", MWS_WIKI_URL: base + "/wiki", MWS_HN_URL: base + "/hn", MWS_GITHUB_URL: base + "/github", ...extra };
}

function run(args, env = mockEnv()) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const noDash = (s) => !/[\u2013\u2014]/.test(s);

// ---------- tests ----------

test("1. all 4 sources merged and deduplicated, exit 0", async () => {
  const r = await run(["search", "model context protocol", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  assert.deepEqual(j.sources, ["ddg", "wiki", "hn", "github"]);
  for (const id of j.sources) assert.equal(j.sourceStatus[id].ok, true);
  // raw: ddg 3 + wiki 2 + hn 3 + github 3 = 11; duplicates: wikipedia MCP (ddg+wiki), github servers (ddg+hn+github)
  assert.equal(j.count, 8);
  const wiki = j.results.find((x) => /wikipedia\.org\/wiki\/Model_Context_Protocol/.test(x.url));
  assert.deepEqual(wiki.sources.sort(), ["ddg", "wiki"]);
  const servers = j.results.find((x) => x.url.replace(/\/$/, "") === "https://github.com/modelcontextprotocol/servers");
  assert.deepEqual(servers.sources.sort(), ["ddg", "github", "hn"]);
  assert.equal(servers.github.stars, 72000);
  assert.equal(servers.hn.points, 90);
  const urls = j.results.map((x) => normalizeUrl(x.url));
  assert.equal(new Set(urls).size, urls.length);
  j.results.forEach((x, i) => assert.equal(x.rank, i + 1));
  const asked = Object.fromEntries(seen.map((s) => [s.id, s.query]));
  assert.equal(asked.ddg.q, "model context protocol");
  assert.equal(asked.wiki.list, "search");
  assert.equal(asked.wiki.srsearch, "model context protocol");
  assert.equal(asked.hn.query, "model context protocol");
  assert.equal(asked.github.q, "model context protocol");
  assert.ok(noDash(r.stdout));
});

test("2. DuckDuckGo uddg= redirect unwrapping", async () => {
  assert.equal(unwrapDdgUrl("//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1&rut=x"), "https://example.com/a?b=1");
  assert.equal(unwrapDdgUrl("https://example.org/direct"), "https://example.org/direct");
  const parsed = parseDdgHtml(DDG_HTML);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].url, "https://modelcontextprotocol.io/");
  assert.equal(parsed[0].title, "Model Context Protocol");
  assert.equal(parsed[0].snippet, "An open protocol that standardizes how apps provide context to LLMs.");
  assert.equal(parsed[1].snippet, "The Model Context Protocol & its design.");
  const r = await run(["search", "mcp", "--sources", "ddg", "--json"]);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.stdout);
  assert.ok(j.results.every((x) => !/uddg=|duckduckgo\.com\/l\//.test(x.url)));
  assert.equal(j.results[0].url, "https://modelcontextprotocol.io/");
});

test("3. Wikipedia HTML tag stripping and canonical URL building", async () => {
  const p = parseWikiJson(WIKI_JSON);
  assert.equal(p[0].url, "https://en.wikipedia.org/wiki/Model_Context_Protocol");
  assert.equal(p[0].snippet, "The Model Context Protocol & tools");
  assert.equal(p[1].url, "https://en.wikipedia.org/wiki/Large_language_model");
  assert.equal(p[1].snippet, 'A language model "trained" on text');
  assert.equal(parseWikiJson({ query: { search: [{ title: "AC/DC (band)", snippet: "" }] } })[0].url, "https://en.wikipedia.org/wiki/AC/DC_(band)");
  const r = await run(["search", "mcp", "--sources", "wiki", "--limit", "2", "--json"]);
  const j = JSON.parse(r.stdout);
  assert.equal(r.code, 0);
  assert.ok(j.results.every((x) => !/<[^>]+>/.test(x.snippet)));
  assert.equal(seen.find((s) => s.id === "wiki").query.srlimit, "2");
  assert.equal(seen.find((s) => s.id === "wiki").query.format, "json");
});

test("4. Hacker News Algolia points and comments extraction", async () => {
  const p = parseHnJson(HN_JSON);
  assert.equal(p[0].points, 512);
  assert.equal(p[0].comments, 233);
  assert.equal(p[1].url, "https://news.ycombinator.com/item?id=42002");
  assert.equal(p[1].snippet, "How do you run MCP?");
  const r = await run(["search", "mcp", "--sources", "hn", "--json"]);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.stdout);
  const first = j.results.find((x) => x.title === "Model Context Protocol launch");
  assert.deepEqual(first.hn, { url: "https://news.ycombinator.com/item?id=42001", points: 512, comments: 233, author: "alice" });
  assert.equal(seen.find((s) => s.id === "hn").query.hitsPerPage, "5");
});

test("5. GitHub stars and description extraction", async () => {
  const p = parseGithubJson(GH_JSON);
  assert.equal(p[0].stars, 72000);
  assert.equal(p[0].title, "modelcontextprotocol/servers");
  assert.equal(p[2].snippet, "");
  const r = await run(["search", "mcp", "--sources", "github", "--json"]);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.stdout);
  assert.equal(j.count, 3);
  assert.equal(j.results[0].github.stars, 72000);
  assert.equal(j.results[0].snippet, "Model Context Protocol Servers");
  assert.equal(j.results[0].github.language, "TypeScript");
  assert.ok(seen.find((s) => s.id === "github").ua.startsWith("multi-web-search/"));
});

test("6. --sources hn,github subset filtering", async () => {
  const r = await run(["search", "mcp", "--sources", "hn,github", "--json"]);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.sources, ["hn", "github"]);
  assert.deepEqual(Object.keys(j.sourceStatus).sort(), ["github", "hn"]);
  assert.deepEqual(seen.map((s) => s.id).sort(), ["github", "hn"]);
  assert.ok(j.results.every((x) => x.sources.every((s) => s === "hn" || s === "github")));
});

test("7. --limit caps results per source", async () => {
  const r = await run(["search", "mcp", "--sources", "hn,github", "--limit", "1", "--json"]);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.stdout);
  assert.equal(j.sourceStatus.hn.count, 1);
  assert.equal(j.sourceStatus.github.count, 1);
  assert.equal(j.count, 2);
  assert.equal(seen.find((s) => s.id === "github").query.per_page, "1");
});

test("8. partial source failure: 1 source 500, 3 succeed, exit 0 with sourceStatus", async () => {
  state.github = { status: 500, body: "boom" };
  const r = await run(["search", "mcp", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.healthySources, 3);
  assert.equal(j.failedSources, 1);
  assert.equal(j.sourceStatus.github.ok, false);
  assert.equal(j.sourceStatus.github.status, 500);
  assert.equal(j.sourceStatus.github.error, "HTTP 500");
  assert.ok(j.count >= 4);
  assert.ok(j.results.every((x) => !x.sources.includes("github") || x.sources.length > 1));
});

test("9. partial timeout is reported and healthy sources still merge", async () => {
  state.ddg = { status: 200, body: DDG_HTML, delay: 1500 };
  const r = await run(["search", "mcp", "--timeout", "300"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /DuckDuckGo \(ddg\): failed, timeout after 300 ms/);
  assert.match(r.stdout, /Wikipedia \(wiki\): ok/);
});

test("10. all sources failing exits 1", async () => {
  for (const id of ["ddg", "wiki", "hn", "github"]) state[id] = { status: 503, body: "" };
  const r = await run(["search", "mcp", "--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, false);
  assert.equal(j.healthySources, 0);
  assert.equal(j.count, 0);
});

test("11. unreachable hosts count as failed sources, exit 1", async () => {
  const dead = "http://127.0.0.1:9/";
  const r = await run(["search", "mcp", "--json"], mockEnv({ MWS_DDG_URL: dead, MWS_WIKI_URL: dead, MWS_HN_URL: dead, MWS_GITHUB_URL: dead }));
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.ok(Object.values(j.sourceStatus).every((s) => s.ok === false && s.error));
});

test("12. --strict on empty results exits 1, without --strict exits 0", async () => {
  state.ddg = { status: 200, body: "<html><body>No results.</body></html>" };
  state.wiki = { status: 200, body: JSON.stringify({ query: { search: [] } }) };
  state.hn = { status: 200, body: JSON.stringify({ hits: [] }) };
  state.github = { status: 200, body: JSON.stringify({ items: [] }) };
  const strict = await run(["search", "zzqqxx", "--strict", "--json"]);
  assert.equal(strict.code, 1);
  assert.equal(JSON.parse(strict.stdout).count, 0);
  const loose = await run(["search", "zzqqxx", "--json"]);
  assert.equal(loose.code, 0);
  assert.equal(JSON.parse(loose.stdout).healthySources, 4);
});

test("13. Markdown text output lists results, attribution, and source status", async () => {
  const r = await run(["search", "mcp"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^# Search results for "mcp"/);
  assert.match(r.stdout, /1\. \[Model Context Protocol\]\(https:\/\/modelcontextprotocol\.io\/\) \(DuckDuckGo\)/);
  assert.match(r.stdout, /DuckDuckGo, Hacker News, GitHub; 90 points, 12 comments; 72000 stars, TypeScript/);
  assert.match(r.stdout, /## Source status/);
  assert.match(r.stdout, /- GitHub \(github\): ok, 3 results/);
  assert.ok(noDash(r.stdout));
});

test("14. --help and --version exit 0", async () => {
  const h = await run(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /multi-web-search search <query>/);
  assert.match(h.stdout, /--sources/);
  const v = await run(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
  const pkg = JSON.parse(readFileSync(path.join(here, "..", "package.json"), "utf8"));
  assert.equal(pkg.version, v.stdout.trim());
});

test("15. invalid --sources, missing query, bad --limit, unknown flag exit 2", async () => {
  for (const args of [
    ["search", "mcp", "--sources", "bing"],
    ["search", "mcp", "--sources"],
    ["search"],
    ["search", "   "],
    ["search", "mcp", "--limit", "0"],
    ["search", "mcp", "--limit", "abc"],
    ["search", "mcp", "--timeout", "-5"],
    ["search", "mcp", "--frobnicate"],
    [],
  ]) {
    const r = await run(args);
    assert.equal(r.code, 2, JSON.stringify(args) + " => " + r.code + " " + r.stderr);
    assert.match(r.stderr, /multi-web-search:/);
  }
  assert.equal(seen.length, 0, "usage errors must not hit any source");
});

test("16. normalizeUrl and mergeResults dedupe across host case, www, trailing slash, and tracking params", () => {
  assert.equal(normalizeUrl("https://WWW.Example.com/Path/?utm_source=x#frag"), normalizeUrl("https://example.com/Path"));
  assert.equal(normalizeUrl("http://en.wikipedia.org/wiki/Foo"), normalizeUrl("https://en.wikipedia.org/wiki/Foo"));
  const merged = mergeResults({
    ddg: [{ title: "A", url: "https://www.example.com/a/", snippet: "" }],
    hn: [{ title: "A2", url: "https://example.com/a?utm_campaign=z", snippet: "snip", hnUrl: "https://news.ycombinator.com/item?id=1", points: 5, comments: 2, author: "x" }],
  }, ["ddg", "hn"]);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].sources, ["ddg", "hn"]);
  assert.equal(merged[0].snippet, "snip");
  assert.equal(merged[0].hn.points, 5);
});

test("17. DuckDuckGo bot challenge page is reported as a failed source, healthy sources still merge", async () => {
  state.ddg = { status: 202, body: '<html><body><div class="anomaly-modal__description">Please complete the following challenge to confirm this search was made by a human.</div></body></html>' };
  const r = await run(["search", "mcp", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.sourceStatus.ddg.ok, false);
  assert.equal(j.sourceStatus.ddg.status, 202);
  assert.match(j.sourceStatus.ddg.error, /bot challenge/);
  assert.equal(j.healthySources, 3);
  assert.ok(j.count > 0);
});

test("18. long Hacker News story text is truncated and dashes are normalized in JSON output", async () => {
  state.hn = { status: 200, body: JSON.stringify({ hits: [{ objectID: "1", title: "Long \u2013 post \u2014 title", url: "https://example.org/long", points: 1, num_comments: 0, story_text: "word ".repeat(200) }] }) };
  const r = await run(["search", "mcp", "--sources", "hn", "--json"]);
  assert.equal(r.code, 0);
  const j = JSON.parse(r.stdout);
  assert.equal(j.results[0].title, "Long - post - title");
  assert.ok(j.results[0].snippet.length <= 283);
  assert.ok(j.results[0].snippet.endsWith("..."));
  assert.ok(noDash(r.stdout));
});
