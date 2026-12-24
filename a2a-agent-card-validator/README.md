# a2a-agent-card-validator

Validate any A2A v0.3 Agent Card in one read-only command. You get a 0 to 100 score, every finding with its JSON path, and a PASS or FAIL verdict with a matching exit code, from a live domain, a card URL, or a local JSON file.

## Install

```bash
git clone https://github.com/epistemedeus/agent-skills-pack
cd agent-skills-pack/skills/a2a-agent-card-validator
npm test
```

Node 22 or newer. Zero dependencies.

## Use

```bash
node cli.mjs https://agent.example.com
node cli.mjs https://agent.example.com/.well-known/agent-card.json --json
node cli.mjs ./agent-card.json --strict
```

## What it checks

- Required fields: `name`, `description`, `url`, `version`, `protocolVersion`, `capabilities`, `defaultInputModes`, `defaultOutputModes`, `skills`.
- HTTPS endpoint, documentation, icon, provider, and interface URLs.
- `capabilities` shape and MIME type modes.
- `provider` organization and URL.
- `securitySchemes` definitions, and `security` plus skill `security` referencing only declared schemes; legacy `authentication` consistency.
- Skill structure: `id`, `name`, `description`, `tags`, `examples`, and unique ids.
- JWS `signatures` encoding.
- Copy hygiene: em and en dashes in card strings.

`--strict` turns every warning into a failure.

## JSON output

```bash
node cli.mjs ./agent-card.json --json
```

```json
{
  "tool": "a2a-agent-card-validator",
  "version": "0.9.0",
  "source": "file",
  "card": { "name": "Example Agent", "version": "1.0.0", "protocolVersion": "0.3.0", "skillCount": 1, "skillIds": ["lookup"] },
  "score": 100,
  "counts": { "pass": 11, "warn": 0, "fail": 0 },
  "findings": [{ "id": "skills", "path": "$.skills", "status": "pass", "message": "1 skill(s) listed" }],
  "verdict": "PASS",
  "exitCode": 0
}
```

## Exit codes

| Code | Meaning |
|---|---|
| 0 | PASS |
| 1 | FAIL, or a warning with `--strict` |
| 2 | Usage error |

## Next step

Fix every failing finding, rerun the validator, and publish the card at `/.well-known/agent-card.json` once it returns PASS.
