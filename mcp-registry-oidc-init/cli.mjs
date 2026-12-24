#!/usr/bin/env node
// mcp-registry-oidc-init CLI
import { init, validateDir, VERSION } from "./lib.mjs";

const HELP = `mcp-registry-oidc-init ${VERSION}

Generate an Official MCP Registry server.json and a GitHub Actions workflow that
publishes it with github-oidc, and validate existing files before publishing.

Usage:
  mcp-registry-oidc-init init --name <io.github.org/server> --version <semver> --description <text>
                              [--remote-url <https://.../mcp>] [--npm-package <pkg>]
                              [--repo <https://github.com/org/repo>] [--title <text>]
                              [--out-dir <dir>] [--dry-run] [--json]
  mcp-registry-oidc-init validate <dir> [--json]
  mcp-registry-oidc-init --help
  mcp-registry-oidc-init --version

init flags:
  --name <name>          Reverse-DNS server name, io.github.<owner>/<server> or <reverse-domain>/<server>
  --version <semver>     Server version, MAJOR.MINOR.PATCH
  --description <text>   Capability description (the registry schema allows up to 100 characters)
  --remote-url <url>     HTTPS Streamable HTTP endpoint, added as remotes[] with type streamable-http
  --npm-package <pkg>    npm package name, added as packages[] with registryType npm and stdio transport
  --repo <url>           HTTPS source repository URL, added as repository
  --title <text>         Optional display title
  --out-dir <dir>        Directory to write files into (default: current directory)
  --dry-run              Print the generated files without writing them
  --json                 Print a JSON report

Generated files:
  server.json
  .github/workflows/publish-mcp-registry.yml

Exit codes:
  0  Success, or validation passed (warnings allowed)
  1  Validation failed
  2  Usage or runtime error
`;

class UsageError extends Error {}

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  const valueFlags = new Set(["name", "version", "description", "remote-url", "npm-package", "repo", "title", "out-dir"]);
  const boolFlags = new Set(["dry-run", "json", "help"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") { flags.help = true; continue; }
    if (a === "-v" || (a === "--version" && (argv[i + 1] === undefined || argv[i + 1].startsWith("-") || !positional.includes("init")))) { flags.versionFlag = true; continue; }
    if (a.startsWith("--")) {
      let key = a.slice(2);
      let value;
      const eq = key.indexOf("=");
      if (eq >= 0) { value = key.slice(eq + 1); key = key.slice(0, eq); }
      if (valueFlags.has(key)) {
        if (value === undefined) {
          value = argv[++i];
          if (value === undefined || (value.startsWith("--") && value.length > 2)) throw new UsageError("--" + key + " needs a value");
        }
        flags[key] = value;
      } else if (boolFlags.has(key)) {
        flags[key] = true;
      } else {
        throw new UsageError("unknown flag --" + key);
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

function printFindings(list) {
  for (const f of list) {
    console.log("  [" + f.level.toUpperCase() + "] " + f.id + " " + f.file + ": " + f.message);
    if (f.fix) console.log("      fix: " + f.fix);
  }
}

function printInit(r) {
  if (!r.ok) {
    console.log("init: validation failed");
    printFindings(r.errors);
    printFindings(r.warnings);
    return;
  }
  if (r.dryRun) {
    for (const [rel, content] of Object.entries(r.files)) {
      console.log("----- " + rel + " (dry run, not written) -----");
      process.stdout.write(content);
    }
  } else {
    console.log("init: wrote " + r.written.length + " files");
    for (const w of r.written) console.log("  " + w);
  }
  printFindings(r.warnings);
  console.log("Next: node cli.mjs validate " + r.outDir);
}

function printValidate(r) {
  console.log("validate " + r.dir + ": " + (r.ok ? "PASS" : "FAIL") + " (" + r.counts.errors + " errors, " + r.counts.warnings + " warnings)");
  if (r.server) console.log("  server: " + r.server.name + " " + r.server.version + ", remotes " + r.server.remotes + ", packages " + r.server.packages);
  printFindings(r.errors);
  printFindings(r.warnings);
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    console.error("error: " + e.message);
    console.error("Run mcp-registry-oidc-init --help for usage.");
    return 2;
  }
  const { flags, positional } = parsed;
  const json = Boolean(flags.json);
  if (flags.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (flags.versionFlag && positional.length === 0) {
    console.log(VERSION);
    return 0;
  }
  if (positional.length === 0) {
    process.stdout.write(HELP);
    return 0;
  }
  const cmd = positional[0];
  try {
    if (cmd === "init") {
      if (positional.length > 1) throw new UsageError("init takes no positional arguments");
      const r = await init({
        name: flags.name,
        version: flags.version,
        description: flags.description,
        remoteUrl: flags["remote-url"],
        npmPackage: flags["npm-package"],
        repo: flags.repo,
        title: flags.title,
        outDir: flags["out-dir"],
        dryRun: Boolean(flags["dry-run"]),
      });
      if (json) console.log(JSON.stringify(r, null, 2));
      else printInit(r);
      return r.exitCode;
    }
    if (cmd === "validate") {
      if (positional.length !== 2) throw new UsageError("validate needs exactly one directory argument");
      const r = await validateDir(positional[1]);
      if (json) console.log(JSON.stringify(r, null, 2));
      else printValidate(r);
      return r.exitCode;
    }
    if (cmd === "help") {
      process.stdout.write(HELP);
      return 0;
    }
    throw new UsageError("unknown command " + JSON.stringify(cmd));
  } catch (e) {
    const usage = e instanceof UsageError || e.usage;
    if (json) console.log(JSON.stringify({ ok: false, exitCode: 2, error: e.message }, null, 2));
    else {
      console.error("error: " + e.message);
      if (usage) console.error("Run mcp-registry-oidc-init --help for usage.");
    }
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
