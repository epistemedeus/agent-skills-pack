# http200-semantic-guard

Catch silent semantic bugs hiding under HTTP 200 OK before your agent acts on corrupted data: wrong-entity returns, cents vs dollars and ms vs s unit drift, currency flips, renamed or missing fields, type changes, and soft-errors served as 200.

## What arrives

- \`cli.mjs\`: a zero-dependency Node 22 CLI with \`check\`, \`--help\`, and \`--version\`.
- \`lib.mjs\`: the detector library, importable from your own agent code.
- \`SKILL.md\`: the Agent Skill with commands, contract format, and output schema.
- Structured JSON findings with \`id\`, \`category\`, \`severity\`, \`path\`, \`expected\`, \`actual\`, and \`message\`.
- Clear exit codes: \`0\` clean, \`1\` semantic bug detected, \`2\` usage or runtime error.

## Price

Free and open source under the MIT license.

## Run it

\`\`\`bash
node cli.mjs check --input response.json --contract contract.json --baseline baseline.json --expect user.id=usr_123 --json
\`\`\`

Pipe or fetch instead:

\`\`\`bash
curl -s https://api.example.com/v1/invoices/inv_1 | node cli.mjs check --stdin --baseline invoice.baseline.json --json
node cli.mjs check --url https://api.example.com/v1/users/usr_123 --expect user.id=usr_123 --json
\`\`\`

## Example

Baseline: \`{ "invoice_id": "inv_1", "amount": 425.0, "currency": "USD" }\`

Response under HTTP 200: \`{ "invoice_id": "inv_1", "amount": 42500, "currency": "USDC" }\`

\`\`\`text
Semantic bug detected: 2 findings (SEM-UNIT x2).
  [error] SEM-UNIT amount: Magnitude jump at amount: baseline 425, now 42500 (100x). This is a 100x scale shift, the classic cents versus dollars (minor versus major unit) drift.
  [error] SEM-UNIT currency: Currency flip at currency: baseline "USD", now "USDC". Currency codes are distinct units.
\`\`\`

Exit code \`1\`.

## Detectors

| ID | Detects |
| --- | --- |
| \`SEM-200-ERR\` | HTML login or error pages and error envelopes returned with 200 |
| \`SEM-ENTITY\` | Wrong-ID, cross-tenant, and fallback-record mismatches |
| \`SEM-UNIT\` | 10x and greater magnitude jumps, 100x and 1000x scale shifts, sign flips, currency flips |
| \`SEM-RENAME\` | Renamed fields across camelCase, snake_case, and kebab-case |
| \`SEM-MISSING\` | Required or baseline fields that disappeared |
| \`SEM-TYPE\` | Field type changes such as number to string or array to null |

## Test

\`\`\`bash
npm test
\`\`\`

## License

MIT
