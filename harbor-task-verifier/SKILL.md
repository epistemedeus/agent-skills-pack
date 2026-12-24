---
name: harbor-task-verifier
description: Strict verifier for Harbor 1.4 benchmark tasks and anti-reward-hacking verifier scripts. Inspects a local Harbor task directory (task.toml, instruction.md, environment/Dockerfile, solution/solve.sh, tests/test.sh, and the test files in tests/), parses task.toml with a built-in TOML parser, checks schema_version 1.4 and the metadata, verifier, agent, and environment tables, and audits reward plumbing, strict shell flags, solution and test leakage, Dockerfile peeking, and trivial rewards. Prints a 0-100 score, pass/warn/fail findings, and a PASS or FAIL verdict. Use before publishing or submitting a Harbor task.
---

# harbor-task-verifier

Verify a Harbor 1.4 task directory in one command and get a 0-100 score, per-check findings, and a PASS or FAIL verdict.

## When to use

- Before publishing a Harbor benchmark task or sending it to a reviewer.
- To confirm `task.toml` declares `schema_version = "1.4"` with complete metadata, timeouts, and resources.
- To audit anti-reward-hacking hygiene in `tests/test.sh`, `instruction.md`, and `environment/Dockerfile`.
- As a CI gate: exit 0 on PASS, exit 1 on FAIL.

## Run

```bash
node cli.mjs ./my-harbor-task
```

Strict mode turns warnings into failures, and `--json` prints the full report:

```bash
node cli.mjs ./my-harbor-task --strict --json
```

## Usage

```
harbor-task-verifier <task-dir> [--strict] [--json] [--help] [--version]
```

| Option | Effect |
|---|---|
| `<task-dir>` | Local Harbor task directory |
| `--strict` | Treat warnings as failures |
| `--json` | Print the JSON report |
| `--help` | Show usage |
| `--version` | Print the version |

## Checks

| Area | Check | Pass when |
|---|---|---|
| Files | `file.*` | `task.toml`, `instruction.md`, `environment/Dockerfile`, `solution/solve.sh`, and `tests/test.sh` exist |
| TOML | `toml.parse` | `task.toml` parses (strings, numbers, booleans, arrays, inline tables, tables, arrays of tables, dotted keys) |
| TOML | `toml.schema_version` | `schema_version = "1.4"` |
| TOML | `toml.metadata.*` | `[metadata]` has `difficulty`, `category`, `tags`, and an author (`author_name` or `[task].authors`) |
| TOML | `toml.verifier.timeout_sec`, `toml.agent.timeout_sec` | Positive numbers |
| TOML | `toml.environment.cpus`, `memory_mb`, `storage_mb` | Positive numbers |
| Instruction | `instruction.nonempty` | `instruction.md` has content |
| Instruction | `instruction.no_secret_leak` | No credential assignments, key-shaped strings, references to `solve.sh`, or solution-only literals |
| Instruction | `instruction.no_assertion_leak` | No exact expected test outputs or assertion statements copied from `tests/` (warn) |
| Solution | `solution.nonempty` | `solution/solve.sh` exists and has commands |
| Tests | `tests.reward_path` | `tests/test.sh` writes `/logs/verifier/reward.txt` or `$HARBOR_REWARD_PATH` |
| Tests | `tests.strict_shell` | `tests/test.sh` enables `-e`, `-u`, and `pipefail` |
| Tests | `tests.assertions` | Tests run a runner or assertions, and a passing reward is written only conditionally |
| Tests | `tests.trivial_reward` | No test file writes `echo 1 > reward.txt` without assertions |
| Tests | `tests.files` | `tests/` holds test files beside `test.sh` (warn when absent) |
| Docker | `docker.no_peek` | `environment/Dockerfile` never copies `solution/`, `tests/`, or parent paths into the agent image |

## Score and verdict

The score is `100 * (pass + 0.5 * warn) / checks`, capped below 100 whenever a check fails. The verdict is `FAIL` when any finding is `fail`, and with `--strict` also when any finding is `warn`. Otherwise the verdict is `PASS`.

## Example output

```
harbor-task-verifier 0.9.0: PASS  score 100/100  (pass 25, warn 0, fail 0)
task: ./my-harbor-task  (example/ledger-fix)
  PASS  file.task.toml                    Present: task.toml
  PASS  toml.schema_version               schema_version = "1.4"
  PASS  tests.reward_path                 tests/test.sh writes the reward under /logs/verifier or $HARBOR_REWARD_PATH
  PASS  tests.strict_shell                tests/test.sh enables set -euo pipefail
  PASS  docker.no_peek                    environment/Dockerfile keeps solution/ and tests/ out of the agent image
```

## JSON report

```json
{
  "tool": "harbor-task-verifier",
  "version": "0.9.0",
  "taskDir": "./my-harbor-task",
  "harborSchema": "1.4",
  "strict": false,
  "task": { "name": "example/ledger-fix", "author": "Ada Example", "difficulty": "medium", "category": "debugging" },
  "score": 100,
  "counts": { "pass": 25, "warn": 0, "fail": 0 },
  "findings": [{ "id": "toml.schema_version", "status": "pass", "message": "schema_version = \"1.4\"" }],
  "verdict": "PASS",
  "exitCode": 0
}
```

## Exit codes

| Code | Meaning |
|---|---|
| 0 | PASS |
| 1 | FAIL |
| 2 | Usage error |

## Test

```bash
npm test
```
