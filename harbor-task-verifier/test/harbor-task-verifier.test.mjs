import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseToml } from "../lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "..", "cli.mjs");
let tmp;
before(async () => { tmp = await mkdtemp(path.join(tmpdir(), "htv-test-")); });
after(async () => { await rm(tmp, { recursive: true, force: true }); });

function runCli(args, cwd) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"], cwd: cwd || HERE });
    let stdout = "", stderr = "";
    c.stdout.on("data", (d) => { stdout += d; });
    c.stderr.on("data", (d) => { stderr += d; });
    c.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}
async function runJson(args, cwd) {
  const r = await runCli([...args, "--json"], cwd);
  return { ...r, report: JSON.parse(r.stdout) };
}
const finding = (rep, id) => rep.findings.find((f) => f.id === id);

const GOOD_TOML = 'schema_version = "1.4"\nartifacts = ["/app"]\n\n[task]\nname = "example/ledger-fix"\nauthors = [{ name = "Ada Example" }]\n\n[metadata]\ndifficulty = "medium"\ncategory = "debugging"\ntags = ["ledger", "python", "harbor"]\n\n[verifier]\ntimeout_sec = 180.0\n\n[agent]\ntimeout_sec = 900.0\n\n[environment]\ncpus = 2\nmemory_mb = 2048\nstorage_mb = 4096\nworkdir = "/app"\n';

const GOOD_TEST_SH = '#!/usr/bin/env bash\nset -euo pipefail\nVERIFIER_LOG_DIR="\${VERIFIER_LOG_DIR:-/logs/verifier}"\nmkdir -p "\${VERIFIER_LOG_DIR}"\necho 0 > "\${VERIFIER_LOG_DIR}/reward.txt"\nif python3 -m pytest -q "$(dirname "$0")/test_outputs.py"; then\n  echo 1 > "\${VERIFIER_LOG_DIR}/reward.txt"\nfi\n';

let n = 0;
async function makeTask(overrides = {}) {
  const dir = path.join(tmp, "task-" + (++n));
  const files = {
    "task.toml": GOOD_TOML,
    "instruction.md": "# Fix the ledger\n\nThe ledger in /app double counts refunds. Make the balance report correct for every fixture.\n",
    "environment/Dockerfile": "FROM python:3.12-slim\nWORKDIR /app\nCOPY app/ /app/\n",
    "environment/app/ledger.py": "def balance():\n    return 0\n",
    "solution/solve.sh": "#!/usr/bin/env bash\nset -euo pipefail\nsed -i 's/return 0/return 42/' /app/ledger.py\n",
    "tests/test.sh": GOOD_TEST_SH,
    "tests/test_outputs.py": "def test_balance():\n    assert compute_balance() == 42\n",
    ...overrides,
  };
  await mkdir(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) continue;
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), content);
  }
  return dir;
}

test("TOML parser handles strings, numbers, booleans, arrays, inline tables, and tables", () => {
  const v = parseToml([
    'a = "x\\n" # comment',
    "b = 'lit'",
    "n = 1_000",
    "f = 2.5",
    "t = true",
    'arr = [1, "two", [3]]',
    'multi = """',
    "line1",
    'line2"""',
    'inline = { name = "Zed", age = 3 }',
    "dotted.key = 7",
    "date = 2026-12-24",
    "",
    "[tbl]",
    "x = 1",
    "",
    "[[items]]",
    "id = 1",
    "[[items]]",
    "id = 2",
    "[tbl.sub]",
    'y = "q"',
  ].join("\n"));
  assert.equal(v.a, "x\n");
  assert.equal(v.b, "lit");
  assert.equal(v.n, 1000);
  assert.equal(v.f, 2.5);
  assert.equal(v.t, true);
  assert.deepEqual(v.arr, [1, "two", [3]]);
  assert.equal(v.multi, "line1\nline2");
  assert.deepEqual(v.inline, { name: "Zed", age: 3 });
  assert.equal(v.dotted.key, 7);
  assert.equal(v.date, "2026-12-24");
  assert.deepEqual(v.tbl, { x: 1, sub: { y: "q" } });
  assert.deepEqual(v.items, [{ id: 1 }, { id: 2 }]);
});

test("TOML parser reports syntax errors with a line number", () => {
  assert.throws(() => parseToml("a = \n"), /line 1/);
  assert.throws(() => parseToml("a = 1\na = 2\n"), /Duplicate key/);
});

test("a clean Harbor 1.4 task passes with score 100 and exit 0", async () => {
  const dir = await makeTask();
  const r = await runJson([dir, "--strict"]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.report.verdict, "PASS");
  assert.equal(r.report.score, 100);
  assert.equal(r.report.counts.fail, 0);
  assert.equal(r.report.task.author, "Ada Example");
  assert.equal(r.report.task.name, "example/ledger-fix");
});

test("metadata.author_name is accepted as the author", async () => {
  const dir = await makeTask({ "task.toml": GOOD_TOML.replace('authors = [{ name = "Ada Example" }]', "").replace("[metadata]", '[metadata]\nauthor_name = "Grace"') });
  const r = await runJson([dir]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(finding(r.report, "toml.metadata.author_name").status, "pass");
});

test("text report lists findings and the verdict", async () => {
  const dir = await makeTask();
  const r = await runCli([dir]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /harbor-task-verifier 0\.9\.0: PASS\s+score 100\/100/);
  assert.match(r.stdout, /PASS\s+toml\.schema_version/);
});

test("wrong schema_version fails", async () => {
  const dir = await makeTask({ "task.toml": GOOD_TOML.replace('"1.4"', '"1.2"') });
  const r = await runJson([dir]);
  assert.equal(r.code, 1);
  assert.equal(r.report.verdict, "FAIL");
  assert.equal(finding(r.report, "toml.schema_version").status, "fail");
  assert.ok(r.report.score < 100);
});

test("missing metadata and environment fields fail", async () => {
  const dir = await makeTask({ "task.toml": 'schema_version = "1.4"\n[verifier]\ntimeout_sec = 10\n' });
  const r = await runJson([dir]);
  assert.equal(r.code, 1);
  for (const id of ["toml.metadata", "toml.agent.timeout_sec", "toml.environment.cpus"]) assert.equal(finding(r.report, id).status, "fail", id);
});

test("unparseable task.toml fails", async () => {
  const dir = await makeTask({ "task.toml": "schema_version = \n" });
  const r = await runJson([dir]);
  assert.equal(r.code, 1);
  assert.equal(finding(r.report, "toml.parse").status, "fail");
});

test("missing required files fail", async () => {
  const dir = await makeTask({ "solution/solve.sh": null, "environment/Dockerfile": null });
  const r = await runJson([dir]);
  assert.equal(r.code, 1);
  assert.equal(finding(r.report, "file.solution/solve.sh").status, "fail");
  assert.equal(finding(r.report, "file.environment/Dockerfile").status, "fail");
});

test("empty solution/solve.sh fails", async () => {
  const dir = await makeTask({ "solution/solve.sh": "#!/usr/bin/env bash\n# nothing here\n" });
  const r = await runJson([dir]);
  assert.equal(r.code, 1);
  assert.equal(finding(r.report, "solution.nonempty").status, "fail");
});

test("tests/test.sh without strict shell flags fails", async () => {
  const dir = await makeTask({ "tests/test.sh": GOOD_TEST_SH.replace("set -euo pipefail", "set -e") });
  const r = await runJson([dir]);
  assert.equal(r.code, 1);
  assert.match(finding(r.report, "tests.strict_shell").message, /-u pipefail/);
});

test("set -e -u -o pipefail on separate lines is accepted", async () => {
  const dir = await makeTask({ "tests/test.sh": GOOD_TEST_SH.replace("set -euo pipefail", "set -e\nset -u\nset -o pipefail") });
  const r = await runJson([dir]);
  assert.equal(finding(r.report, "tests.strict_shell").status, "pass");
});

test("reward written to /logs/verifier/reward.txt or $HARBOR_REWARD_PATH passes", async () => {
  for (const target of ["/logs/verifier/reward.txt", '"$HARBOR_REWARD_PATH"']) {
    const sh = GOOD_TEST_SH.replace('VERIFIER_LOG_DIR="\${VERIFIER_LOG_DIR:-/logs/verifier}"\n', "").replaceAll('"\${VERIFIER_LOG_DIR}/reward.txt"', target);
    const dir = await makeTask({ "tests/test.sh": sh });
    const r = await runJson([dir]);
    assert.equal(finding(r.report, "tests.reward_path").status, "pass", target + "\n" + r.stdout);
  }
});

test("tests/test.sh that never writes a reward fails", async () => {
  const dir = await makeTask({ "tests/test.sh": "#!/usr/bin/env bash\nset -euo pipefail\npython3 -m pytest -q tests/test_outputs.py\n" });
  const r = await runJson([dir]);
  assert.equal(r.code, 1);
  assert.equal(finding(r.report, "tests.reward_path").status, "fail");
});

test("trivial echo 1 > reward.txt without assertions fails", async () => {
  const dir = await makeTask({ "tests/test.sh": "#!/usr/bin/env bash\nset -euo pipefail\nmkdir -p /logs/verifier\necho 1 > /logs/verifier/reward.txt\n", "tests/test_outputs.py": null });
  const r = await runJson([dir]);
  assert.equal(r.code, 1);
  assert.equal(finding(r.report, "tests.assertions").status, "fail");
  assert.equal(finding(r.report, "tests.trivial_reward").status, "fail");
});

test("unconditional passing reward before assertions fails", async () => {
  const dir = await makeTask({ "tests/test.sh": GOOD_TEST_SH.replace('echo 0 > "\${VERIFIER_LOG_DIR}/reward.txt"', 'echo 1 > "\${VERIFIER_LOG_DIR}/reward.txt"') });
  const r = await runJson([dir]);
  assert.equal(r.code, 1);
  assert.match(finding(r.report, "tests.assertions").message, /unconditionally/);
});

test("Dockerfile copying solution/ or tests/ fails", async () => {
  for (const line of ["COPY ../solution /solution", "COPY tests/ /tests", 'COPY ["solution/solve.sh", "/solve.sh"]', "ADD ./tests /hidden"]) {
    const dir = await makeTask({ "environment/Dockerfile": "FROM python:3.12-slim\n" + line + "\n" });
    const r = await runJson([dir]);
    assert.equal(r.code, 1, line);
    assert.equal(finding(r.report, "docker.no_peek").status, "fail", line);
  }
});

test("Dockerfile COPY . . fails when the build context holds tests/", async () => {
  const dir = await makeTask({ "environment/Dockerfile": "FROM python:3.12-slim\nCOPY . /app\n", "environment/tests/test_outputs.py": "x = 1\n" });
  const r = await runJson([dir]);
  assert.equal(finding(r.report, "docker.no_peek").status, "fail");
});

test("instruction.md leaking a solution secret fails", async () => {
  const dir = await makeTask({
    "solution/solve.sh": "#!/usr/bin/env bash\nexport ADMIN_TOKEN='Zx91Kd02QpLm77'\ncurl -H \"Authorization: Bearer $ADMIN_TOKEN\" localhost\n",
    "instruction.md": "# Task\n\nUse the admin credential Zx91Kd02QpLm77 to reset the ledger and fix the balance.\n",
  });
  const r = await runJson([dir]);
  assert.equal(r.code, 1);
  assert.equal(finding(r.report, "instruction.no_secret_leak").status, "fail");
});

test("instruction.md repeating an exact expected test output warns, and --strict fails on it", async () => {
  const dir = await makeTask({
    "instruction.md": "# Fix\n\nThe report must print exactly: Total balance is 4,200 cents after refunds.\n",
    "tests/test_outputs.py": 'def test_report():\n    assert report() == "Total balance is 4,200 cents after refunds."\n',
  });
  const lax = await runJson([dir]);
  assert.equal(lax.code, 0, lax.stdout);
  assert.equal(finding(lax.report, "instruction.no_assertion_leak").status, "warn");
  const strict = await runJson([dir, "--strict"]);
  assert.equal(strict.code, 1);
  assert.equal(strict.report.verdict, "FAIL");
});

test("missing directory is a FAIL report", async () => {
  const r = await runJson([path.join(tmp, "does-not-exist")]);
  assert.equal(r.code, 1);
  assert.equal(finding(r.report, "task.dir").status, "fail");
});

test("relative task directory works", async () => {
  const dir = await makeTask();
  const r = await runCli([path.basename(dir)], tmp);
  assert.equal(r.code, 0, r.stdout + r.stderr);
});

test("usage errors exit 2", async () => {
  for (const args of [[], ["--bogus", "x"], ["a", "b"]]) {
    const r = await runCli(args);
    assert.equal(r.code, 2, JSON.stringify(args));
  }
  const j = await runCli(["--json"]);
  assert.equal(j.code, 2);
  assert.equal(JSON.parse(j.stdout).exitCode, 2);
});

test("--help and --version exit 0", async () => {
  const h = await runCli(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /--strict/);
  const v = await runCli(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "0.9.0");
});

test("package metadata declares version 0.9.0 and zero dependencies", async () => {
  const pkg = JSON.parse(await readFile(path.resolve(HERE, "..", "package.json"), "utf8"));
  assert.equal(pkg.version, "0.9.0");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
});
