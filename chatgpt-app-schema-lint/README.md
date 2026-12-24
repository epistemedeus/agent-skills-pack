# chatgpt-app-schema-lint

Get a clear PASS or FAIL on your ChatGPT Apps tool schemas, plus a ready-to-edit evaluation suite, in one command.

You get a rule-by-rule report covering tool names, titles and descriptions, `additionalProperties: false` on every object schema, `required` keys, byte size limits, prompt-steering wording, and annotations. The scaffold command writes 5 positive and 3 negative evaluation cases built from your real tool names, descriptions, and parameters, and `lint --evals` confirms the suite is complete. Point it at a local tools JSON file or a live MCP Streamable HTTP URL.

Price: free, open-source CLI under the MIT license.

Run it:

```bash
node cli.mjs lint tools.json --json
node cli.mjs scaffold tools.json --out evals.json
node cli.mjs lint tools.json --evals evals.json --json
node cli.mjs lint https://your-server.example.com/mcp --json
```

Requires Node.js 22 or newer. Exit codes: 0 PASS, 1 lint blockers, 2 usage or runtime error. See [SKILL.md](SKILL.md) for every rule and the JSON output schema.
