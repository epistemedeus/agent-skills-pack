---
name: harbor-task-lint
description: Validate a Harbor 1.4 task directory (task.toml, instruction.md, environment/Dockerfile, solution/solve.sh, tests/test.sh verifier, /logs/verifier/reward.txt output) before HUD DataVendor submission. Use when preparing, reviewing, or packaging a Harbor task and you need a fast static check that the layout, schema, verifier isolation, and reward writing are submission ready.
---

# harbor-task-lint

Check in one command whether a Harbor 1.4 task directory is ready for HUD DataVendor submission. The CLI reads the task directory, runs six rule groups, and returns READY or BLOCKED with every finding, its file, and its line. It is a static check written in Node 22 with zero dependencies and a built-in TOML parser.

## When to run it

1. After authoring or editing a Harbor 1.4 task and before packaging it for HUD DataVendor.
2. When reviewing a task someone else produced and you need to confirm the verifier is isolated from the agent and the solution.
3. In CI, as a gate that fails the build when a task has lint blockers.

## Run

```bash
node cli.mjs check ./harbor_task --json
```

The bare form works too:

```bash
node cli.mjs ./harbor_task
```

Help and version:

```bash
node cli.mjs --help
node cli.mjs --version
```

## Flags

| Flag | Meaning |
| --- | --- |
| `--json` | Print the full JSON report instead of the text summary |
| `-h`, `--help` | Show usage |
| `-v`, `--version` | Print the version |

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | READY: no lint blockers (warnings may be present) |
| 1 | BLOCKED: one or more lint blockers found |
| 2 | Usage or runtime error, such as a missing path or unknown option |

## Rule IDs

| Rule | What it checks |
| --- | --- |
| `HARBOR-TOML` | `task.toml` exists and parses; `schema_version = "1.4"` (or `version = "1.4"`); an author via `metadata.author_name` or `[task].authors`; `metadata.difficulty`, `metadata.category`, non-empty `metadata.tags`; `verifier.timeout_sec`; `agent.timeout_sec`; `environment.cpus` and `environment.memory_mb` or `environment.memory`; `environment.build_timeout_sec` is positive when present; `[task].name` is `org/name` when `[task]` is present |
| `HARBOR-INST` | `instruction.md` exists, is non-empty, and does not reference `solution/`, `solve.sh`, verifier files (`/tests/`, `tests/test.sh`, `test_outputs.py`), or the reward output (`/logs/verifier`, `reward.txt`) |
| `HARBOR-ENV` | `environment/Dockerfile` exists (or `environment.docker_image` is set); has a valid `FROM`; no `COPY` or `ADD` brings `tests/`, `solution/`, or the whole build context into the agent image; no build step touches the reward output |
| `HARBOR-SOLVE` | `solution/solve.sh` exists, is non-empty, has an executable bit or a shell shebang, and is not a `TODO` or `FIXME` placeholder stub or a no-op |
| `HARBOR-TEST` | `tests/test.sh` (or `test.bash`, `run.sh`, `verify.sh`) exists, has a valid shebang, writes `reward.txt` under `/logs/verifier`, and does not rely on `solution/` at test time |
| `HARBOR-ANTIHACK` | The Dockerfile does not reference `tests/` or `solution/`; the verifier does not hardcode a passing reward without assertions; reward values stay within 0 to 1; no world-writable files; no symlinks escaping the task or leaking `tests/` or `solution/` into `environment/`; no solution, verifier, or reward files inside `environment/` |

Errors block submission. Warnings (for example an unpinned `FROM`, a shared verifier mode, or a short instruction) are reported and keep exit code 0.

## JSON output schema

```json
{
  "tool": "harbor-task-lint",
  "version": "1.0.0",
  "taskDir": "/abs/path/to/harbor_task",
  "ok": true,
  "verdict": "READY",
  "summary": { "errors": 0, "warnings": 0, "checks": 6 },
  "rules": {
    "HARBOR-TOML": { "status": "pass", "errors": 0, "warnings": 0 }
  },
  "findings": [
    { "rule": "HARBOR-TEST", "severity": "error", "code": "TEST_REWARD_MISSING", "message": "...", "file": "tests/test.sh", "line": 3 }
  ]
}
```

- `verdict` is `READY`, `BLOCKED`, or `ERROR` (usage error with `--json`, exit 2).
- `rules` has one entry per rule ID; `status` is `pass`, `warn`, or `fail`.
- Each finding has `severity` of `error` or `warning`; `file` and `line` appear when known.

## Workflow

1. Run `node cli.mjs check <task-dir> --json`.
2. If the exit code is 1, fix each error finding at the reported file and line, then run it again.
3. If the exit code is 0, the task is statically ready for submission.
