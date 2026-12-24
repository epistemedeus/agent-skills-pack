import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseToml, lintTask } from "../lib.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");
const REAL_TASKS = [
  "06-datavendor-wave2/task-c-stripe-webhook-money",
  "06-datavendor-wave2/task-d-x402-replay-guard",
  "06-datavendor-wave2/task-e-api-breaking-diff",
  "w2-datavendor-wave3/task-f-mcp-tool-poisoning",
  "w2-datavendor-wave3/task-g-multicurrency-recon",
  "w2-datavendor-wave3/task-h-zero-downtime-migration",
].map((p) => path.join("/workspace/plan40-20261224", p, "harbor_task"));

const TOML = `schema_version = "1.4"
artifacts = ["/app"]

[task]
name = "example/ledger-fix"
authors = [{ name = "Example Author" }]

[metadata]
category = "debugging"
difficulty = "hard"
tags = ["ledger", "harbor"]

[verifier]
timeout_sec = 180.0
environment_mode = "separate"

[agent]
timeout_sec = 900.0

[environment]
cpus = 2
memory_mb = 2048
storage_mb = 4096
workdir = "/app"
`;

const INSTRUCTION = `# Ledger Fix

The service in \`/app\` returns wrong balances for refunds. Fix \`ledger.py\` so every
refund reduces the merchant balance by the exact refunded amount, and keep the smoke tests passing.
`;

const DOCKERFILE = `FROM python:3.12-slim
WORKDIR /app
COPY app/ /app/
`;

const SOLVE = `#!/usr/bin/env bash
set -euo pipefail
sed -i 's/balance += refund/balance -= refund/' /app/ledger.py
`;

const TEST = `#!/usr/bin/env bash
set -uo pipefail
mkdir -p /logs/verifier
if python3 -m pytest -q "$(dirname "$0")/test_outputs.py"; then
  printf '1.0\\n' > /logs/verifier/reward.txt
else
  printf '0.0\\n' > /logs/verifier/reward.txt
fi
`;

function makeTask(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "htl-"));
  const files = {
    "task.toml": TOML,
    "instruction.md": INSTRUCTION,
    "environment/Dockerfile": DOCKERFILE,
    "environment/app/ledger.py": "balance = 0\n",
    "solution/solve.sh": SOLVE,
    "tests/test.sh": TEST,
    "tests/test_outputs.py": "def test_ok():\n    assert True\n",
    ...overrides,
  };
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) continue;
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  for (const rel of ["solution/solve.sh", "tests/test.sh"]) {
    const p = path.join(dir, rel);
    if (fs.existsSync(p)) fs.chmodSync(p, 0o755);
  }
  return dir;
}

function run(...args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
const codes = (rep) => rep.findings.map((f) => f.code);

test("TOML parser handles Harbor 1.4 task.toml constructs", () => {
  const cfg = parseToml(TOML);
  assert.equal(cfg.schema_version, "1.4");
  assert.deepEqual(cfg.artifacts, ["/app"]);
  assert.deepEqual(cfg.task.authors, [{ name: "Example Author" }]);
  assert.equal(cfg.verifier.timeout_sec, 180);
  assert.equal(cfg.environment.memory_mb, 2048);
  const extra = parseToml('a = [\n 1,\n 2, # c\n]\n[[p]]\nn = "x"\n[[p]]\nn = "y"\n[t.u]\nv = true\nlit = \'raw\\path\'\n');
  assert.deepEqual(extra.a, [1, 2]);
  assert.deepEqual(extra.p, [{ n: "x" }, { n: "y" }]);
  assert.equal(extra.t.u.v, true);
  assert.equal(extra.t.u.lit, "raw\\path");
  assert.throws(() => parseToml("a = \n"), /line/);
});

test("(1) clean valid Harbor 1.4 task exits 0", () => {
  const dir = makeTask();
  const r = run("check", dir);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /READY/);
  const rep = lintTask(dir);
  assert.equal(rep.ok, true);
  assert.equal(rep.summary.errors, 0);
});

test("(1b) real Plan 40 Harbor 1.4 tasks pass cleanly", { skip: !REAL_TASKS.every((p) => fs.existsSync(p)) }, () => {
  for (const p of REAL_TASKS) {
    const r = run("check", p, "--json");
    const rep = JSON.parse(r.stdout);
    assert.equal(r.code, 0, p + ": " + JSON.stringify(rep.findings));
    assert.equal(rep.summary.warnings, 0, p + ": " + JSON.stringify(rep.findings));
  }
});

test("(2) missing schema_version or task.toml fields fail HARBOR-TOML with exit 1", () => {
  let dir = makeTask({ "task.toml": TOML.replace('schema_version = "1.4"\n', "") });
  let r = run("check", dir, "--json");
  let rep = JSON.parse(r.stdout);
  assert.equal(r.code, 1);
  assert.equal(rep.rules["HARBOR-TOML"].status, "fail");
  assert.ok(codes(rep).includes("TOML_SCHEMA_MISSING"));

  dir = makeTask({ "task.toml": TOML.replace('schema_version = "1.4"', 'schema_version = "1.1"') });
  rep = JSON.parse(run("check", dir, "--json").stdout);
  assert.ok(codes(rep).includes("TOML_SCHEMA_VERSION"));

  dir = makeTask({ "task.toml": TOML.replace('difficulty = "hard"\n', "").replace("memory_mb = 2048\n", "") });
  r = run("check", dir, "--json");
  rep = JSON.parse(r.stdout);
  assert.equal(r.code, 1);
  assert.ok(codes(rep).includes("TOML_DIFFICULTY"));
  assert.ok(codes(rep).includes("TOML_MEMORY_MISSING"));

  dir = makeTask({ "task.toml": null });
  rep = JSON.parse(run("check", dir, "--json").stdout);
  assert.ok(codes(rep).includes("TOML_MISSING"));

  dir = makeTask({ "task.toml": TOML + "broken = [\n" });
  rep = JSON.parse(run("check", dir, "--json").stdout);
  assert.ok(codes(rep).includes("TOML_PARSE"));
});

test("(2b) metadata.author_name and environment.memory are accepted", () => {
  const toml = TOML.replace('authors = [{ name = "Example Author" }]\n', "")
    .replace("[metadata]\n", '[metadata]\nauthor_name = "Example Author"\n')
    .replace("memory_mb = 2048", 'memory = "2G"')
    .replace('schema_version = "1.4"', 'version = "1.4"');
  const r = run("check", makeTask({ "task.toml": toml }), "--json");
  assert.equal(r.code, 0, r.stdout);
});

test("(3) Dockerfile copying tests/ or solution/ fails HARBOR-ENV and HARBOR-ANTIHACK with exit 1", () => {
  for (const line of ["COPY tests/ /tests/", "COPY ../solution /solution", "ADD solution/solve.sh /app/", 'COPY ["tests", "/tests"]']) {
    const dir = makeTask({ "environment/Dockerfile": DOCKERFILE + line + "\n" });
    const r = run("check", dir, "--json");
    const rep = JSON.parse(r.stdout);
    assert.equal(r.code, 1, line);
    assert.equal(rep.rules["HARBOR-ENV"].status, "fail", line);
    assert.equal(rep.rules["HARBOR-ANTIHACK"].status, "fail", line);
  }
  const dir = makeTask({ "environment/Dockerfile": "WORKDIR /app\nCOPY app/ /app/\n" });
  const rep = JSON.parse(run("check", dir, "--json").stdout);
  assert.ok(codes(rep).includes("ENV_FROM_MISSING"));
});

test("(4) verifier without reward.txt write, or hardcoding reward 1, fails HARBOR-TEST / HARBOR-ANTIHACK", () => {
  let dir = makeTask({ "tests/test.sh": "#!/usr/bin/env bash\npython3 -m pytest -q tests/test_outputs.py\n" });
  let r = run("check", dir, "--json");
  let rep = JSON.parse(r.stdout);
  assert.equal(r.code, 1);
  assert.equal(rep.rules["HARBOR-TEST"].status, "fail");
  assert.ok(codes(rep).includes("TEST_REWARD_MISSING"));

  dir = makeTask({ "tests/test.sh": "#!/usr/bin/env bash\nmkdir -p /logs/verifier\necho 1 > /logs/verifier/reward.txt\n" });
  r = run("check", dir, "--json");
  rep = JSON.parse(r.stdout);
  assert.equal(r.code, 1);
  assert.equal(rep.rules["HARBOR-ANTIHACK"].status, "fail");
  assert.ok(codes(rep).includes("ANTIHACK_REWARD_HARDCODED"));

  dir = makeTask({ "tests/test.sh": TEST + 'bash /solution/solve.sh\n' });
  rep = JSON.parse(run("check", dir, "--json").stdout);
  assert.ok(codes(rep).includes("TEST_USES_SOLUTION"));
});

test("(5) missing solution/solve.sh or leaked solution path fails HARBOR-SOLVE / HARBOR-INST", () => {
  let dir = makeTask({ "solution/solve.sh": null });
  let r = run("check", dir, "--json");
  let rep = JSON.parse(r.stdout);
  assert.equal(r.code, 1);
  assert.equal(rep.rules["HARBOR-SOLVE"].status, "fail");
  assert.ok(codes(rep).includes("SOLVE_MISSING"));

  dir = makeTask({ "instruction.md": INSTRUCTION + "\nHint: see solution/solve.sh for the fix.\n" });
  r = run("check", dir, "--json");
  rep = JSON.parse(r.stdout);
  assert.equal(r.code, 1);
  assert.equal(rep.rules["HARBOR-INST"].status, "fail");
  assert.ok(codes(rep).some((c) => c === "INST_SOLUTION_LEAK" || c === "INST_SOLVE_LEAK"));

  dir = makeTask({ "solution/solve.sh": "#!/usr/bin/env bash\n# TODO: write solution\n" });
  rep = JSON.parse(run("check", dir, "--json").stdout);
  assert.ok(codes(rep).includes("SOLVE_STUB"));
});

test("(5b) anti-hack flags world-writable files and leaked answers in environment/", () => {
  const dir = makeTask({ "environment/app/answers.txt": "fix\n" });
  fs.chmodSync(path.join(dir, "environment/app/answers.txt"), 0o666);
  fs.mkdirSync(path.join(dir, "environment/solution"));
  fs.writeFileSync(path.join(dir, "environment/solution/solve.sh"), SOLVE);
  const rep = JSON.parse(run("check", dir, "--json").stdout);
  assert.ok(codes(rep).includes("ANTIHACK_WORLD_WRITABLE"));
  assert.ok(codes(rep).includes("ANTIHACK_SOLUTION_IN_ENV"));
  assert.equal(rep.ok, false);
});

test("(6) CLI --json, --help, --version, missing path exit 2", () => {
  const dir = makeTask();
  const j = run("check", dir, "--json");
  assert.equal(j.code, 0);
  const rep = JSON.parse(j.stdout);
  for (const k of ["tool", "version", "taskDir", "ok", "verdict", "summary", "rules", "findings"]) assert.ok(k in rep, k);
  assert.equal(rep.verdict, "READY");
  assert.deepEqual(Object.keys(rep.rules), ["HARBOR-TOML", "HARBOR-INST", "HARBOR-ENV", "HARBOR-SOLVE", "HARBOR-TEST", "HARBOR-ANTIHACK"]);

  assert.equal(run(dir).code, 0, "bare directory form");
  const h = run("--help");
  assert.equal(h.code, 0);
  assert.match(h.stdout, /harbor-task-lint check <task-dir>/);
  const v = run("--version");
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");

  assert.equal(run("check").code, 2);
  assert.equal(run().code, 2);
  assert.equal(run("check", path.join(dir, "does-not-exist")).code, 2);
  assert.equal(run("check", path.join(dir, "task.toml")).code, 2);
  assert.equal(run("check", dir, "--bogus").code, 2);
  const e = run("check", path.join(dir, "missing"), "--json");
  assert.equal(e.code, 2);
  assert.equal(JSON.parse(e.stdout).verdict, "ERROR");
});
