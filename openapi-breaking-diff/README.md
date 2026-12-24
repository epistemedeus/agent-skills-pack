# openapi-breaking-diff

Catch breaking API changes before agents, SDKs, and clients break in production. openapi-breaking-diff compares two OpenAPI 3.x specs and names every breaking change with a rule ID, the endpoint, and the exact location.

## What arrives

- A pass or fail verdict for the change between a base spec and a head spec.
- Every breaking change with its rule ID: removed paths and operations, newly required parameters and request fields, type and enum narrowing, removed 2xx responses and response fields, response type and nullable widening, and tightened authentication.
- Warnings and non-breaking additions listed separately, so additive releases pass with exit code 0.
- Local `$ref` resolution with cycle protection, for JSON and YAML specs.
- Human-readable text output, or structured JSON with `--json` for CI and agents.
- Exit codes built for pipelines: 0 no breaking changes, 1 breaking changes detected, 2 usage or parse error.
- A zero-dependency Node 22 CLI plus `SKILL.md` so coding agents can run the check themselves.

## Price

Free and open source under the MIT license.

## Run it

```bash
node cli.mjs diff ./openapi.main.json ./openapi.pr.json
```

More options:

```bash
node cli.mjs diff ./openapi.v1.yaml ./openapi.v2.yaml --json
node cli.mjs diff ./base.json ./head.yaml --fail-on-warn
```

Run the test suite:

```bash
npm test
```

Full command reference, rule IDs, and JSON schema: [SKILL.md](SKILL.md).
