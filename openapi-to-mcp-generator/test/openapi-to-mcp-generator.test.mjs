import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtemp, readFile, writeFile, access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateTools, snakeCase, annotationsFor, resolveRefs, strictSchema } from "../lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "cli.mjs");

function run(args, input) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: process.env });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (input !== undefined) child.stdin.end(input);
  });
}

function runServer(serverPath, messages, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [serverPath], { env: { ...process.env, ...env } });
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.on("close", () => resolve(stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))));
    child.stdin.end(messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
  });
}

const tmp = () => mkdtemp(path.join(os.tmpdir(), "o2m-"));

const SPEC = {
  openapi: "3.0.3",
  info: { title: "Pet Store", version: "1.2.0" },
  servers: [{ url: "https://{env}.example.com/v1", variables: { env: { default: "api" } } }],
  paths: {
    "/pets": {
      get: { operationId: "listPets", summary: "List pets", parameters: [{ $ref: "#/components/parameters/Limit" }, { name: "status", in: "query", schema: { type: "string" } }, { name: "X-Trace", in: "header", required: true, schema: { type: "string" } }] },
      post: { operationId: "createPet", summary: "Create a pet", description: "Adds a pet \u2014 returns it", requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/NewPet" } } } } },
    },
    "/pets/{petId}": {
      parameters: [{ name: "petId", in: "path", required: true, schema: { type: "integer" } }],
      get: { summary: "Get pet" },
      put: { operationId: "updatePet", requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/NewPet" } } } } },
      patch: { operationId: "patchPet", requestBody: { content: { "application/json": { schema: { type: "array", items: { type: "string" } } } } } },
      delete: { operationId: "deletePet" },
    },
  },
  components: {
    parameters: { Limit: { name: "limit", in: "query", schema: { type: "integer", maximum: 100 } } },
    schemas: {
      NewPet: { type: "object", required: ["name", "owner", "ghost"], properties: { name: { type: "string", nullable: true }, owner: { $ref: "#/components/schemas/Owner" }, detail: { type: "object", properties: { note: { type: "string" } } } } },
      Owner: { type: "object", properties: { id: { type: "string" }, pet: { $ref: "#/components/schemas/NewPet" } } },
    },
  },
};

async function specFile(spec = SPEC) {
  const dir = await tmp();
  const f = path.join(dir, "spec.json");
  await writeFile(f, JSON.stringify(spec));
  return { dir, f };
}

function listen(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, "127.0.0.1", () => resolve({ srv, url: "http://127.0.0.1:" + srv.address().port, close: () => new Promise((r) => srv.close(r)) }));
  });
}

const byName = (tools, n) => tools.find((t) => t.name === n);

test("snake_case and name helpers", () => {
  assert.equal(snakeCase("listPets"), "list_pets");
  assert.equal(snakeCase("getHTTPResponse"), "get_http_response");
  assert.equal(snakeCase("Pets.list-all"), "pets_list_all");
});

test("annotations inferred from HTTP method", () => {
  assert.deepEqual(annotationsFor("get"), { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  assert.deepEqual(annotationsFor("HEAD"), { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  assert.equal(annotationsFor("delete").destructiveHint, true);
  assert.equal(annotationsFor("put").idempotentHint, true);
  assert.deepEqual(annotationsFor("post"), { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
  assert.equal(annotationsFor("patch").idempotentHint, false);
});

test("generates one tool per operation with names from operationId or method + path", () => {
  const r = generateTools(SPEC);
  assert.equal(r.tool_count, 6);
  assert.deepEqual(r.tools.map((t) => t.name), ["list_pets", "create_pet", "get_pets_by_pet_id", "update_pet", "delete_pet", "patch_pet"]);
  assert.equal(r.base_url, "https://api.example.com/v1");
});

test("resolves parameter and schema $ref pointers", () => {
  const r = generateTools(SPEC);
  const list = byName(r.tools, "list_pets");
  assert.equal(list.inputSchema.properties.limit.maximum, 100);
  const create = byName(r.tools, "create_pet");
  assert.equal(create.inputSchema.properties.owner.properties.id.type, "string");
  assert.ok(!JSON.stringify(r.tools).includes("$ref"));
});

test("recursive refs are collapsed without infinite recursion", () => {
  const r = generateTools(SPEC);
  const owner = byName(r.tools, "create_pet").inputSchema.properties.owner;
  assert.equal(owner.properties.pet.type, "object");
  assert.match(r.warnings.join(" "), /recursive/);
});

test("unresolved refs produce a warning", () => {
  const warnings = [];
  const out = resolveRefs({ components: {} }, { $ref: "#/components/schemas/Missing" }, warnings);
  assert.deepEqual(out, {});
  assert.match(warnings[0], /unresolved/);
});

test("inputSchema is strict with recursive additionalProperties false and valid required", () => {
  const r = generateTools(SPEC);
  const create = byName(r.tools, "create_pet");
  assert.equal(create.inputSchema.type, "object");
  assert.equal(create.inputSchema.additionalProperties, false);
  assert.equal(create.inputSchema.properties.detail.additionalProperties, false);
  assert.equal(create.inputSchema.properties.owner.additionalProperties, false);
  assert.deepEqual(create.inputSchema.required, ["name", "owner"]);
  assert.deepEqual(byName(r.tools, "list_pets").inputSchema.required, ["X-Trace"]);
  assert.deepEqual(byName(r.tools, "update_pet").inputSchema.required, ["petId"]);
});

test("OpenAPI 3.0 nullable becomes a null type union; 3.1 type arrays kept", () => {
  assert.deepEqual(byName(generateTools(SPEC).tools, "create_pet").inputSchema.properties.name.type, ["string", "null"]);
  const s = strictSchema({ type: ["string", "null"] }, "3.1.0");
  assert.deepEqual(s.type, ["string", "null"]);
});

test("non-object request body is exposed as a body argument", () => {
  const patch = byName(generateTools(SPEC).tools, "patch_pet");
  assert.equal(patch.inputSchema.properties.body.type, "array");
});

test("titles and descriptions are clean and dash free", () => {
  const r = generateTools(SPEC);
  assert.equal(byName(r.tools, "delete_pet").title, "Delete Pet");
  assert.equal(byName(r.tools, "list_pets").description, "List pets. Calls GET /pets.");
  assert.ok(!/[\u2013\u2014]/.test(JSON.stringify(r.tools)));
  assert.match(byName(r.tools, "create_pet").description, /Adds a pet - returns it/);
});

test("include-methods filters operations", async () => {
  const { f } = await specFile();
  const res = await run([f, "--include-methods", "GET,POST", "--json"]);
  assert.equal(res.code, 0);
  const out = JSON.parse(res.stdout);
  assert.deepEqual(out.tools.map((t) => t.name), ["list_pets", "create_pet", "get_pets_by_pet_id"]);
});

test("out-dir writes tools.json and mcp-server.mjs; dry-run writes nothing", async () => {
  const { dir, f } = await specFile();
  const out = path.join(dir, "gen");
  const res = await run([f, "--out-dir", out, "--json"]);
  assert.equal(res.code, 0);
  const tools = JSON.parse(await readFile(path.join(out, "tools.json"), "utf8"));
  assert.equal(tools.tools.length, 6);
  await access(path.join(out, "mcp-server.mjs"));
  const dry = path.join(dir, "dry");
  const d = await run([f, "--out-dir", dry, "--dry-run", "--json"]);
  assert.equal(d.code, 0);
  assert.equal(JSON.parse(d.stdout).dry_run, true);
  await assert.rejects(access(dry));
});

test("emit-server includes server source; base-url overrides", async () => {
  const { f } = await specFile();
  const res = await run([f, "--emit-server", "--base-url", "https://override.example.com", "--json"]);
  const out = JSON.parse(res.stdout);
  assert.match(out.server, /^#!\/usr\/bin\/env node/);
  assert.match(out.server, /https:\/\/override\.example\.com/);
  assert.equal(out.base_url, "https://override.example.com");
});

test("generated server answers initialize, tools/list and forwards tools/call over HTTP", async () => {
  const seen = [];
  const api = await listen(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    seen.push({ method: req.method, url: req.url, trace: req.headers["x-trace"], body });
    res.writeHead(req.method === "DELETE" ? 204 : 200, { "content-type": "application/json" });
    res.end(req.method === "DELETE" ? "" : JSON.stringify({ ok: true, url: req.url }));
  });
  try {
    const { dir, f } = await specFile();
    const out = path.join(dir, "gen");
    assert.equal((await run([f, "--out-dir", out])).code, 0);
    const server = path.join(out, "mcp-server.mjs");
    const replies = await runServer(server, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_pets", arguments: { limit: 5, status: "sold", "X-Trace": "t1" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "create_pet", arguments: { name: "Rex", owner: { id: "o1" } } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "delete_pet", arguments: { petId: 7 } } },
      { jsonrpc: "2.0", id: 6, method: "nope" },
    ], { API_BASE_URL: api.url + "/v1" });
    assert.equal(replies.length, 6);
    const byId = Object.fromEntries(replies.map((x) => [x.id, x]));
    assert.equal(byId[1].result.serverInfo.name, "pet_store_mcp");
    assert.equal(byId[2].result.tools.length, 6);
    assert.equal(byId[3].result.isError, false);
    assert.equal(byId[6].error.code, -32601);
    assert.deepEqual(seen.map((s) => s.method + " " + s.url).sort(), ["DELETE /v1/pets/7", "GET /v1/pets?limit=5&status=sold", "POST /v1/pets"]);
    assert.equal(seen.find((s) => s.method === "GET").trace, "t1");
    assert.deepEqual(JSON.parse(seen.find((s) => s.method === "POST").body), { name: "Rex", owner: { id: "o1" } });
  } finally {
    await api.close();
  }
});

test("generated server serves Streamable HTTP on --http", async () => {
  const { dir, f } = await specFile();
  const out = path.join(dir, "gen");
  await run([f, "--out-dir", out]);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [path.join(out, "mcp-server.mjs"), "--http", String(port)]);
  try {
    await new Promise((r) => child.stderr.once("data", r));
    const res = await fetch("http://127.0.0.1:" + port + "/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).result.tools.length, 6);
  } finally {
    child.kill();
  }
});

test("loads a spec from an HTTP URL and sends X-Pilot-QA: 1", async () => {
  let qa = null;
  const mock = await listen((req, res) => {
    qa = req.headers["x-pilot-qa"];
    if (req.url === "/missing") { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(SPEC));
  });
  try {
    const res = await run([mock.url + "/openapi.json", "--json"]);
    assert.equal(res.code, 0);
    assert.equal(JSON.parse(res.stdout).tool_count, 6);
    assert.equal(qa, "1");
    const bad = await run([mock.url + "/missing", "--json"]);
    assert.equal(bad.code, 1);
    assert.match(JSON.parse(bad.stdout).error, /HTTP 404/);
  } finally {
    await mock.close();
  }
});

test("invalid specs exit 1", async () => {
  const dir = await tmp();
  const cases = [["bad.json", "{nope"], ["sw.json", JSON.stringify({ swagger: "2.0", paths: {} })], ["nopaths.json", JSON.stringify({ openapi: "3.1.0" })]];
  for (const [n, c] of cases) {
    const f = path.join(dir, n);
    await writeFile(f, c);
    const res = await run([f]);
    assert.equal(res.code, 1, n);
  }
  assert.equal((await run([path.join(dir, "absent.json")])).code, 1);
});

test("usage errors exit 2; help and version exit 0", async () => {
  assert.equal((await run([])).code, 2);
  assert.equal((await run(["a.json", "--bogus"])).code, 2);
  assert.equal((await run(["a.json", "--include-methods", "FETCH"])).code, 2);
  assert.equal((await run(["a.json", "--out-dir"])).code, 2);
  const h = await run(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /--emit-server/);
  const v = await run(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "0.9.0");
});

test("duplicate operationIds get unique tool names", () => {
  const spec = { openapi: "3.1.0", paths: { "/a": { get: { operationId: "dup" } }, "/b": { get: { operationId: "dup" } } } };
  assert.deepEqual(generateTools(spec).tools.map((t) => t.name), ["dup", "dup_2"]);
});
