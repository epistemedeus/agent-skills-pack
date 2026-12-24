# harbor-task-lint

Know in one command whether a Harbor 1.4 task is ready for HUD DataVendor submission. Point it at a task directory and get a READY or BLOCKED verdict with every finding, file, and line.

## What arrives

- A zero-dependency Node 22 CLI, `harbor-task-lint`, with a built-in TOML parser for `task.toml`.
- Six rule groups: `HARBOR-TOML`, `HARBOR-INST`, `HARBOR-ENV`, `HARBOR-SOLVE`, `HARBOR-TEST`, and `HARBOR-ANTIHACK`.
- Checks for `schema_version = "1.4"`, metadata, timeouts, and resources; instruction leaks of solution or verifier paths; Dockerfile copies of `tests/` or `solution/`; runnable `solution/solve.sh`; a `tests/test.sh` verifier that writes `/logs/verifier/reward.txt` from real assertions; world-writable or leaked answer files.
- Text and JSON reports, plus exit codes 0 READY, 1 BLOCKED, 2 error.
- Verified READY with 0 errors and 0 warnings on all 6 Plan 40 Harbor 1.4 tasks from DataVendor wave 2 and wave 3.
- An Agent Skill (`SKILL.md`) that tells agents when and how to lint a task.

## Price

Free and open source under the MIT license.

## Next action

```bash
node cli.mjs check ./harbor_task --json
```

Run the tests with `npm test`.
