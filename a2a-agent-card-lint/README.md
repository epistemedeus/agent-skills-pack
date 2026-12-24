# a2a-agent-card-lint

Confirm in one command that an A2A v0.3 Agent Card is complete, secure, and ready for clients to discover.

**What arrives:** a zero-dependency Node 22 CLI and Agent Skill that lints a local `agent-card.json`, a card URL, or an origin, which resolves to `<origin>/.well-known/agent-card.json`. It checks required fields, `protocolVersion` 0.3.x, HTTPS endpoints, capability booleans, MIME input and output modes, skill structure with unique IDs, and dash hygiene in customer-facing strings. Results print as text or JSON, with exit code 0 for PASS and 1 for FAIL.

**Price:** free, open-source CLI under the MIT license.

## Run it

```bash
node cli.mjs lint https://agent.example.com --json
```

Lint a local card:

```bash
node cli.mjs lint ./examples/agent-card.json
```

## Checks

| Rule | What it confirms |
|---|---|
| `A2A-PROTO` | `protocolVersion` is A2A 0.3.x |
| `A2A-REQ` | `name`, `description`, `url`, `version`, `capabilities`, `defaultInputModes`, `defaultOutputModes`, and `skills` are present |
| `A2A-HTTPS` | Endpoint, provider, documentation, icon, and interface URLs use https |
| `A2A-CAP` | `capabilities` is an object with boolean flags |
| `A2A-MODES` | Default input and output modes are non-empty lists of MIME types |
| `A2A-SKILLS` | Every skill has a unique `id`, `name`, `description`, and `tags` |
| `A2A-HYGIENE` | Card and skill copy uses plain hyphens, commas, and colons |

See [SKILL.md](SKILL.md) for flags, exit codes, and the JSON output format.

## Test

```bash
npm test
```

## License

MIT
