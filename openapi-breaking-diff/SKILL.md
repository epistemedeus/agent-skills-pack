---
name: openapi-breaking-diff
description: Detect semantic breaking changes between two OpenAPI 3.x specs (JSON or YAML) before agents, SDKs, or clients break in production. Resolves local $ref with cycle protection and reports removed paths and operations, newly required parameters and request fields, parameter and body type or enum narrowing, removed 2xx responses and response fields, response type and nullable widening, and tightened auth, each with a rule ID, severity, and exit code.
---

# openapi-breaking-diff

Compare a base OpenAPI 3.x spec with a head spec and get a precise list of breaking, warning, and non-breaking changes.

## When to run it

- Before merging an API change that agents, SDKs, or generated clients consume.
- In CI on every pull request that touches an OpenAPI document.
- Before publishing a new API version or MCP or tool wrapper built on an HTTP API.
- When a client starts failing against an endpoint that still returns HTTP 200.

## Requirements

Node.js 22 or newer. Zero npm dependencies.

## Commands

```bash
node cli.mjs diff <base-spec> <head-spec> [--json] [--fail-on-warn]
node cli.mjs --help
node cli.mjs --version
```

| Argument or flag | Meaning |
|---|---|
| `<base-spec>` | OpenAPI 3.x document before the change, `.json`, `.yaml`, or `.yml` |
| `<head-spec>` | OpenAPI 3.x document after the change, `.json`, `.yaml`, or `.yml` |
| `--json` | Print the structured JSON report instead of text |
| `--fail-on-warn` | Exit 1 when warnings exist and no breaking change was found |

Inputs may mix JSON and YAML. The YAML reader handles block mappings, block sequences, flow collections (`[a, b]`, `{a: b}`), quoted and plain scalars, block scalars (`|`, `>`), and comments.

Local `$ref` pointers (`#/components/...`, including path items, parameters, request bodies, responses, and schemas) are resolved on both sides, with cycle protection for recursive schemas. `allOf` members are merged before comparison.

## Examples

```bash
node cli.mjs diff ./openapi.main.json ./openapi.pr.json
node cli.mjs diff ./openapi.v1.yaml ./openapi.v2.yaml --json
node cli.mjs diff ./base.json ./head.yaml --fail-on-warn
```

## Exit codes

| Code | Meaning |
|---|---|
| 0 | No breaking changes (warnings allowed unless `--fail-on-warn` is set) |
| 1 | Breaking changes detected, or warnings present with `--fail-on-warn` |
| 2 | Usage or parse error, such as a missing argument, unknown flag, unreadable file, invalid JSON or YAML, or a Swagger 2.0 document |

## Rule IDs

### Breaking

| ID | Change |
|---|---|
| OAPI-PATH-REMOVED | Endpoint path removed |
| OAPI-OP-REMOVED | HTTP method removed from an existing path |
| OAPI-PARAM-REQUIRED-ADDED | New required query, header, path, or cookie parameter, or an existing optional parameter became `required: true` |
| OAPI-PARAM-REMOVED | Path parameter removed (breaking). Removing a query, header, or cookie parameter is a warning |
| OAPI-PARAM-TYPE-CHANGED | Parameter schema type or format changed, enum value removed, or enum added |
| OAPI-REQ-REQUIRED-ADDED | `requestBody` became required, a new required `requestBody` was added, or a request JSON field became required (nested fields included) |
| OAPI-REQ-TYPE-CHANGED | Request body field type or format changed, enum narrowed, null no longer accepted, or JSON content type dropped |
| OAPI-RES-REMOVED | 2xx success response status code removed |
| OAPI-RES-FIELD-REMOVED | Property removed from a 2xx response JSON schema, recursively through nested objects, array `items`, and map values |
| OAPI-RES-TYPE-CHANGED | 2xx response property type or format changed, or nullable widened (`nullable: false` to `true`, or `type: ["string", "null"]`) |
| OAPI-AUTH-TIGHTENED | Security requirement added to an operation that previously allowed anonymous access (operation or root `security`, where `[]` or `{}` means anonymous) |

### Warning

| ID | Change |
|---|---|
| OAPI-PARAM-REMOVED | Existing optional query, header, or cookie parameter removed |
| OAPI-SPEC-VERSION-CHANGED | OpenAPI major version changed between the two documents |

### Non-breaking (severity `info`)

| ID | Change |
|---|---|
| OAPI-PATH-ADDED | New path |
| OAPI-OP-ADDED | New HTTP method on an existing path |
| OAPI-PARAM-OPTIONAL-ADDED | New optional parameter |
| OAPI-PARAM-RELAXED | Required parameter became optional |
| OAPI-PARAM-ENUM-WIDENED | Parameter enum gained values or was removed |
| OAPI-REQ-OPTIONAL-ADDED | New optional requestBody |
| OAPI-REQ-FIELD-ADDED | New optional request field |
| OAPI-REQ-FIELD-REMOVED | Request field removed |
| OAPI-REQ-RELAXED | Required request field or requestBody became optional |
| OAPI-REQ-ENUM-WIDENED | Request enum gained values or was removed |
| OAPI-RES-ADDED | New 2xx response |
| OAPI-RES-FIELD-ADDED | New response field |
| OAPI-RES-ENUM-CHANGED | Response enum changed |
| OAPI-AUTH-RELAXED | Operation now allows anonymous access |

## JSON output schema

```json
{
  "ok": false,
  "base": "./openapi.main.json",
  "head": "./openapi.pr.json",
  "breakingCount": 1,
  "warningCount": 0,
  "nonBreakingCount": 2,
  "failOnWarn": false,
  "changes": [
    {
      "id": "OAPI-RES-FIELD-REMOVED",
      "severity": "breaking",
      "path": "/pets",
      "method": "GET",
      "location": "responses.200[].owner.phone",
      "message": "response field phone removed"
    }
  ]
}
```

- `ok`: true when `breakingCount` is 0, and also `warningCount` is 0 when `failOnWarn` is true.
- `severity`: `breaking`, `warning`, or `info` (non-breaking).
- `path` and `method`: the endpoint and HTTP method, or null for document-level changes. OpenAPI 3.1 webhooks appear as `webhook:<name>`.
- `location`: where inside the operation the change sits, for example `parameter.query.limit`, `requestBody.name`, or `responses.200.items.price`. Array items use `[]`, map values use `.*`.

## Library use

```js
import { diffFiles, diffSpecs } from "./lib.mjs";
const report = await diffFiles("./base.json", "./head.json");
const same = diffSpecs(baseObject, headObject);
```

## Tests

```bash
npm test
```
