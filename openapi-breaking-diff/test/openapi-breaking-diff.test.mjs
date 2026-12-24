import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { diffSpecs, parseYaml } from "../lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "cli.mjs");
const dir = mkdtempSync(join(tmpdir(), "obd-"));
let counter = 0;

function write(name, content) {
  const file = join(dir, counter++ + "-" + name);
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  return file;
}

function run(args) {
  const r = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function diffFiles(base, head, extra = []) {
  const b = write("base.json", base);
  const h = write("head.json", head);
  const r = run(["diff", b, h, "--json", ...extra]);
  let json = null;
  try { json = JSON.parse(r.stdout); } catch {}
  return { ...r, json };
}

const ids = (report, severity) => report.changes.filter((c) => !severity || c.severity === severity).map((c) => c.id);

const jsonRes = (schema) => ({ description: "ok", content: { "application/json": { schema } } });

function baseSpec() {
  return {
    openapi: "3.0.3",
    info: { title: "Pets", version: "1.0.0" },
    paths: {
      "/pets": {
        get: {
          parameters: [
            { name: "limit", in: "query", required: false, schema: { type: "integer" } },
            { name: "status", in: "query", schema: { type: "string", enum: ["available", "pending", "sold"] } },
          ],
          responses: {
            "200": jsonRes({ $ref: "#/components/schemas/PetList" }),
            "404": { description: "none" },
          },
        },
        post: {
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/NewPet" } } },
          },
          responses: { "201": jsonRes({ $ref: "#/components/schemas/Pet" }) },
        },
      },
      "/pets/{id}": {
        get: {
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": jsonRes({ $ref: "#/components/schemas/Pet" }) },
        },
        delete: {
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "204": { description: "gone" } },
        },
      },
      "/health": {
        get: { responses: { "200": jsonRes({ type: "object", properties: { ok: { type: "boolean" } } }) } },
      },
    },
    components: {
      schemas: {
        PetList: { type: "array", items: { $ref: "#/components/schemas/Pet" } },
        Pet: {
          type: "object",
          required: ["id", "name"],
          properties: {
            id: { type: "integer" },
            name: { type: "string" },
            nickname: { type: "string", nullable: false },
            owner: {
              type: "object",
              properties: { email: { type: "string" }, phone: { type: "string" } },
            },
          },
        },
        NewPet: {
          type: "object",
          required: ["name"],
          properties: {
            name: { type: "string" },
            age: { type: "integer" },
            kind: { type: "string", enum: ["cat", "dog"] },
          },
        },
      },
    },
  };
}

const clone = (x) => JSON.parse(JSON.stringify(x));

test("1. additive non-breaking changes exit 0", () => {
  const base = baseSpec();
  const head = clone(base);
  head.paths["/owners"] = { get: { responses: { "200": jsonRes({ type: "array", items: { type: "string" } }) } } };
  head.paths["/pets"].put = { responses: { "200": jsonRes({ $ref: "#/components/schemas/Pet" }) } };
  head.paths["/pets"].get.parameters.push({ name: "offset", in: "query", required: false, schema: { type: "integer" } });
  head.paths["/pets"].get.responses["206"] = jsonRes({ $ref: "#/components/schemas/PetList" });
  head.components.schemas.Pet.properties.createdAt = { type: "string", format: "date-time" };
  head.components.schemas.NewPet.properties.color = { type: "string" };
  head.components.schemas.NewPet.properties.kind.enum.push("bird");
  const r = diffFiles(base, head);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.breakingCount, 0);
  assert.equal(r.json.warningCount, 0);
  assert.ok(r.json.nonBreakingCount >= 6, JSON.stringify(r.json.changes));
  for (const id of ["OAPI-PATH-ADDED", "OAPI-OP-ADDED", "OAPI-PARAM-OPTIONAL-ADDED", "OAPI-RES-ADDED", "OAPI-RES-FIELD-ADDED", "OAPI-REQ-FIELD-ADDED"]) {
    assert.ok(ids(r.json).includes(id), "missing " + id + " in " + ids(r.json));
  }
  assert.ok(r.json.changes.every((c) => c.severity === "info"));

  const same = diffFiles(base, base);
  assert.equal(same.code, 0);
  assert.deepEqual(same.json.changes, []);
});

test("2. removed path and removed HTTP method exit 1", () => {
  const base = baseSpec();
  const head = clone(base);
  delete head.paths["/health"];
  delete head.paths["/pets/{id}"].delete;
  const r = diffFiles(base, head);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.breakingCount, 2);
  const pathRemoved = r.json.changes.find((c) => c.id === "OAPI-PATH-REMOVED");
  assert.equal(pathRemoved.path, "/health");
  const opRemoved = r.json.changes.find((c) => c.id === "OAPI-OP-REMOVED");
  assert.equal(opRemoved.path, "/pets/{id}");
  assert.equal(opRemoved.method, "DELETE");
});

test("3. newly required query param and newly required requestBody field exit 1", () => {
  const base = baseSpec();
  const head = clone(base);
  head.paths["/pets"].get.parameters[0].required = true;
  head.paths["/pets"].get.parameters.push({ name: "tenant", in: "header", required: true, schema: { type: "string" } });
  head.components.schemas.NewPet.properties.ownerId = { type: "string" };
  head.components.schemas.NewPet.required.push("ownerId");
  head.components.schemas.NewPet.required.push("age");
  const r = diffFiles(base, head);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const breaking = r.json.changes.filter((c) => c.severity === "breaking");
  assert.equal(breaking.filter((c) => c.id === "OAPI-PARAM-REQUIRED-ADDED").length, 2, JSON.stringify(breaking));
  const reqFields = breaking.filter((c) => c.id === "OAPI-REQ-REQUIRED-ADDED").map((c) => c.location).sort();
  assert.deepEqual(reqFields, ["requestBody.age", "requestBody.ownerId"]);
  assert.ok(breaking.every((c) => c.method === "GET" || c.method === "POST"));

  // requestBody itself becoming required
  const b2 = baseSpec();
  b2.paths["/pets"].post.requestBody.required = false;
  const h2 = clone(b2);
  h2.paths["/pets"].post.requestBody.required = true;
  const r2 = diffFiles(b2, h2);
  assert.equal(r2.code, 1);
  assert.deepEqual(ids(r2.json, "breaking"), ["OAPI-REQ-REQUIRED-ADDED"]);
});

test("4. removed 2xx response field and response type change through $ref exit 1", () => {
  const base = baseSpec();
  const head = clone(base);
  delete head.components.schemas.Pet.properties.owner.properties.phone;
  head.components.schemas.Pet.properties.id = { type: "string" };
  head.components.schemas.Pet.properties.nickname.nullable = true;
  const r = diffFiles(base, head);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const breaking = r.json.changes.filter((c) => c.severity === "breaking");
  const removed = breaking.filter((c) => c.id === "OAPI-RES-FIELD-REMOVED");
  assert.ok(removed.some((c) => c.location === "responses.200[].owner.phone"), JSON.stringify(removed));
  assert.ok(removed.some((c) => c.location === "responses.201.owner.phone"), JSON.stringify(removed));
  const typed = breaking.filter((c) => c.id === "OAPI-RES-TYPE-CHANGED");
  assert.ok(typed.some((c) => c.location === "responses.200[].id" && /integer to string/.test(c.message)), JSON.stringify(typed));
  assert.ok(typed.some((c) => c.location === "responses.200[].nickname" && /nullable/.test(c.message)), JSON.stringify(typed));

  // OpenAPI 3.1 nullable form and removed 2xx status
  const b3 = baseSpec();
  b3.openapi = "3.1.0";
  const h3 = clone(b3);
  h3.components.schemas.Pet.properties.name = { type: ["string", "null"] };
  delete h3.paths["/pets"].post.responses["201"];
  const r3 = diffFiles(b3, h3);
  assert.equal(r3.code, 1);
  assert.ok(ids(r3.json, "breaking").includes("OAPI-RES-TYPE-CHANGED"));
  assert.ok(ids(r3.json, "breaking").includes("OAPI-RES-REMOVED"));
});

test("5. enum narrowing and tightened auth exit 1", () => {
  const base = baseSpec();
  const head = clone(base);
  head.paths["/pets"].get.parameters[1].schema.enum = ["available", "sold"];
  head.components.schemas.NewPet.properties.kind.enum = ["cat"];
  head.paths["/pets/{id}"].get.security = [{ apiKey: [] }];
  const r = diffFiles(base, head);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const breaking = ids(r.json, "breaking");
  assert.ok(breaking.includes("OAPI-PARAM-TYPE-CHANGED"), JSON.stringify(r.json.changes));
  assert.ok(breaking.includes("OAPI-REQ-TYPE-CHANGED"), JSON.stringify(r.json.changes));
  assert.ok(breaking.includes("OAPI-AUTH-TIGHTENED"), JSON.stringify(r.json.changes));

  // Global security that allows anonymous ({}) stays open; adding a required scheme at root tightens.
  const b2 = baseSpec();
  b2.security = [{}, { apiKey: [] }];
  const h2 = clone(b2);
  h2.security = [{ apiKey: [] }];
  const r2 = diffFiles(b2, h2);
  assert.equal(r2.code, 1);
  assert.equal(ids(r2.json, "breaking").filter((x) => x === "OAPI-AUTH-TIGHTENED").length, 5);

  // Parameter type change and removed parameter severities
  const b3 = baseSpec();
  const h3 = clone(b3);
  h3.paths["/pets"].get.parameters[0].schema.type = "string";
  h3.paths["/pets"].get.parameters.splice(1, 1);
  const r3 = diffFiles(b3, h3);
  assert.equal(r3.code, 1);
  assert.ok(ids(r3.json, "breaking").includes("OAPI-PARAM-TYPE-CHANGED"));
  assert.ok(ids(r3.json, "warning").includes("OAPI-PARAM-REMOVED"));
  const strict = diffFiles(b3, h3, ["--fail-on-warn"]);
  assert.equal(strict.json.breakingCount, 1);
});

test("5b. warnings alone pass unless --fail-on-warn", () => {
  const base = baseSpec();
  const head = clone(base);
  head.paths["/pets"].get.parameters.splice(1, 1);
  const r = diffFiles(base, head);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.warningCount, 1);
  const strict = diffFiles(base, head, ["--fail-on-warn"]);
  assert.equal(strict.code, 1);
  assert.equal(strict.json.ok, false);
});

test("5c. YAML specs and cyclic $ref resolve cleanly", () => {
  const yamlBase = [
    "openapi: 3.1.0",
    "info:",
    "  title: Tree",
    "  version: 1.0.0",
    "paths:",
    "  /nodes:",
    "    get:",
    "      parameters:",
    "        - name: depth",
    "          in: query",
    "          schema:",
    "            type: integer",
    "      responses:",
    "        '200':",
    "          description: ok",
    "          content:",
    "            application/json:",
    "              schema:",
    "                $ref: '#/components/schemas/Node'",
    "components:",
    "  schemas:",
    "    Node:",
    "      type: object",
    "      properties:",
    "        id: { type: string }",
    "        label: { type: string }",
    "        children:",
    "          type: array",
    "          items:",
    "            $ref: '#/components/schemas/Node'",
    "",
  ].join("\n");
  const parsed = parseYaml(yamlBase);
  assert.equal(parsed.paths["/nodes"].get.responses["200"].content["application/json"].schema.$ref, "#/components/schemas/Node");
  const yamlHead = yamlBase.replace("        label: { type: string }\n", "        label: { type: integer }\n");
  const b = write("base.yaml", yamlBase);
  const h = write("head.yml", yamlHead);
  const r = run(["diff", b, h, "--json"]);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  const json = JSON.parse(r.stdout);
  assert.ok(json.changes.some((c) => c.id === "OAPI-RES-TYPE-CHANGED" && c.location === "responses.200.label"));

  const same = run(["diff", b, write("same.yaml", yamlBase), "--json"]);
  assert.equal(same.code, 0, same.stdout + same.stderr);
  assert.deepEqual(JSON.parse(same.stdout).changes, []);

  // Mixed JSON base and YAML head
  const mixed = run(["diff", write("base.json", parsed), h, "--json"]);
  assert.equal(mixed.code, 1);
});

test("6. CLI --json, --help, --version, and missing or invalid file exit 2", () => {
  const base = baseSpec();
  const head = clone(base);
  delete head.paths["/health"];
  const b = write("base.json", base);
  const h = write("head.json", head);

  const j = run(["diff", b, h, "--json"]);
  assert.equal(j.code, 1);
  const report = JSON.parse(j.stdout);
  for (const key of ["ok", "breakingCount", "warningCount", "nonBreakingCount", "changes"]) assert.ok(key in report, key);
  for (const c of report.changes) {
    for (const key of ["id", "severity", "path", "method", "location", "message"]) assert.ok(key in c, key);
  }

  const text = run(["diff", b, h]);
  assert.equal(text.code, 1);
  assert.match(text.stdout, /OAPI-PATH-REMOVED/);
  assert.match(text.stdout, /FAIL: 1 breaking/);

  const help = run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /openapi-breaking-diff diff <base-spec> <head-spec>/);
  assert.match(help.stdout, /--fail-on-warn/);

  const version = run(["--version"]);
  assert.equal(version.code, 0);
  assert.equal(version.stdout.trim(), "1.0.0");

  assert.equal(run([]).code, 2);
  assert.equal(run(["diff", b]).code, 2);
  assert.equal(run(["compare", b, h]).code, 2);
  assert.equal(run(["diff", b, h, "--bogus"]).code, 2);
  assert.equal(run(["diff", b, join(dir, "missing.json")]).code, 2);
  const bad = write("bad.json", "{ not json");
  const badRun = run(["diff", b, bad]);
  assert.equal(badRun.code, 2);
  assert.match(badRun.stderr, /cannot parse/);
  const notSpec = write("array.json", "[1,2]");
  assert.equal(run(["diff", b, notSpec]).code, 2);
  const swagger = write("swagger.json", { swagger: "2.0", paths: {} });
  assert.equal(run(["diff", b, swagger]).code, 2);
});

test("package metadata declares zero dependencies", () => {
  const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8"));
  assert.equal(pkg.name, "openapi-breaking-diff");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.dependencies, undefined);
  assert.equal(typeof diffSpecs, "function");
});
