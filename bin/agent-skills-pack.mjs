#!/usr/bin/env node
// agent-skills-pack: one command to list, run, and audit all 25 Agent Skills, plus a cross-client MCP installer.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import {
  VERSION, PACK_NAME, SKILLS, MCP_SERVERS, UsageError,
  findSkill, suggestSkill, searchRoots, resolveSkillCli, listSkills, renderSkillList,
  selectServers, renderMcpConfig, checkAllHealth, renderHealth, auditClawhubManifests, buildPublishManifest,
} from "../lib.mjs";

const HELP = `${PACK_NAME} ${VERSION}

Run any of the 25 zero-dependency Agent Skills with one command, list them, audit their
ClawHub manifests, and print paste-ready MCP client configs for the live Railway MCP servers.

Usage:
  agent-skills-pack list [--json] [--tag <tag>]
  agent-skills-pack run <skill> [args...]
  agent-skills-pack <skill> [args...]
  agent-skills-pack install-mcp [--client <id>] [--servers <list>] [--format <fmt>] [--health] [--timeout <ms>]
  agent-skills-pack audit-clawhub [--json] [--write-manifest <file>]
  agent-skills-pack --help | --version

Commands:
  list            list all 25 skills with descriptions, tags, and live MCP counterparts
  run             run <skill>/cli.mjs with the given args and return its exit code
  install-mcp     print paste-ready MCP configs for ${MCP_SERVERS.length} live Railway MCP servers
  audit-clawhub   audit all 25 clawhub.yaml manifests (exit 0 when all pass, 1 on any finding)

install-mcp options:
  --client <id>     all (default) | claude | claude-desktop | claude-code | cursor | cline | kilo | windsurf | codex
  --servers <list>  all (default) | comma list of: ${MCP_SERVERS.map((s) => s.id).join(", ")}
  --format <fmt>    markdown (default) | raw | json
  --health          read-only GET /healthz on each selected server (sends X-Pilot-QA: 1)
  --timeout <ms>    health check timeout per server (default 8000)

Skill lookup roots (first match wins): AGENT_SKILLS_PACK_ROOTS, ./skills/<skill>, ./<skill>,
then the Plan 40 workspace folders 11-agent-skills-pack, w3-skills-and-plugins/skills,
w4-skills-pack-20/skills, w6-skills-25/skills.

Examples:
  npx github:epistemedeus/agent-skills-pack list
  npx github:epistemedeus/agent-skills-pack mcp-store-gate --help
  npx github:epistemedeus/agent-skills-pack run x402-bazaar-audit --help
  npx github:epistemedeus/agent-skills-pack install-mcp --client cursor --format raw

Exit codes: skill exit code for run, 0 ok, 1 audit finding or unhealthy server, 2 usage error.
`;

function fail(msg, code = 2) {
  process.stderr.write(`${PACK_NAME}: ${msg}\n`);
  process.exit(code);
}

function takeValue(argv, i, key, inline) {
  if (inline !== undefined) return [inline, i];
  const v = argv[i + 1];
  if (v === undefined) throw new UsageError(`${key} needs a value`);
  return [v, i + 1];
}

function splitFlag(a) {
  const eq = a.indexOf("=");
  return a.startsWith("--") && eq > 0 ? [a.slice(0, eq), a.slice(eq + 1)] : [a, undefined];
}

function cmdList(argv) {
  const opts = { json: false, tag: null };
  for (let i = 0; i < argv.length; i++) {
    const [key, inline] = splitFlag(argv[i]);
    if (key === "--json") opts.json = true;
    else if (key === "--tag") { let v; [v, i] = takeValue(argv, i, key, inline); opts.tag = v; }
    else if (key === "--help" || key === "-h") { process.stdout.write(HELP); return 0; }
    else throw new UsageError(`unknown option for list: ${argv[i]}`);
  }
  const roots = searchRoots();
  const skills = listSkills({ tag: opts.tag, roots });
  if (opts.json) {
    process.stdout.write(JSON.stringify({ pack: PACK_NAME, version: VERSION, count: skills.length, skills }, null, 2) + "\n");
  } else {
    process.stdout.write(renderSkillList(skills));
  }
  return 0;
}

function cmdRun(slug, args) {
  if (!slug) throw new UsageError("run needs a skill name. Try: agent-skills-pack list");
  const skill = findSkill(slug);
  if (!skill) {
    const sug = suggestSkill(slug);
    throw new UsageError(`unknown skill: ${slug}.${sug.length ? " Did you mean: " + sug.join(", ") + "?" : ""} Run "agent-skills-pack list" to see all ${SKILLS.length} skills.`);
  }
  const roots = searchRoots();
  const cli = resolveSkillCli(slug, roots);
  if (!cli) {
    process.stderr.write(`${PACK_NAME}: could not find ${slug}/cli.mjs. Searched:\n${roots.map((r) => "  " + r).join("\n")}\n`);
    return 1;
  }
  const res = spawnSync(process.execPath, [cli, ...args], { stdio: "inherit" });
  if (res.error) {
    process.stderr.write(`${PACK_NAME}: failed to start ${slug}: ${res.error.message}\n`);
    return 1;
  }
  if (res.signal) return 128 + signalNumber(res.signal);
  return res.status ?? 1;
}

function signalNumber(sig) {
  const map = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };
  return map[sig] ?? 1;
}

async function cmdInstallMcp(argv) {
  const opts = { client: "all", servers: "all", format: "markdown", health: false, timeout: 8000 };
  for (let i = 0; i < argv.length; i++) {
    const [key, inline] = splitFlag(argv[i]);
    if (key === "--help" || key === "-h") { process.stdout.write(HELP); return 0; }
    if (key === "--health") { opts.health = true; continue; }
    if (["--client", "--servers", "--format", "--timeout"].includes(key)) {
      let v; [v, i] = takeValue(argv, i, key, inline);
      if (key === "--timeout") {
        const n = Number(v);
        if (!Number.isInteger(n) || n <= 0) throw new UsageError(`--timeout needs a positive integer, got ${v}`);
        opts.timeout = n;
      } else opts[key.slice(2)] = v;
    } else throw new UsageError(`unknown option for install-mcp: ${argv[i]}`);
  }
  const servers = selectServers(opts.servers);
  let out = renderMcpConfig(opts.client, servers, opts.format);
  let code = 0;
  if (opts.health) {
    const results = await checkAllHealth(servers, { timeoutMs: opts.timeout });
    if (results.some((r) => r.status !== "healthy")) code = 1;
    if (opts.format === "json") {
      const parsed = JSON.parse(out);
      parsed.health = results;
      out = JSON.stringify(parsed, null, 2) + "\n";
    } else {
      out = out.trimEnd() + "\n\n" + renderHealth(results, opts.format);
    }
  }
  process.stdout.write(out);
  return code;
}

function cmdAudit(argv) {
  let json = false;
  let writeManifest = null;
  for (let i = 0; i < argv.length; i++) {
    const [key, inline] = splitFlag(argv[i]);
    if (key === "--json") json = true;
    else if (key === "--write-manifest") { [writeManifest, i] = takeValue(argv, i, key, inline); }
    else if (key === "--help" || key === "-h") { process.stdout.write(HELP); return 0; }
    else throw new UsageError(`unknown option for audit-clawhub: ${argv[i]}`);
  }
  const roots = searchRoots();
  const audit = auditClawhubManifests(SKILLS, roots);
  if (writeManifest) writeFileSync(writeManifest, JSON.stringify(buildPublishManifest({ roots }), null, 2) + "\n");
  if (json) {
    process.stdout.write(JSON.stringify({
      total: audit.total, passed: audit.passed, failed: audit.failed,
      emDashHits: audit.emDashHits, enDashHits: audit.enDashHits, externalDeps: audit.externalDeps,
      duplicateSlugs: audit.duplicateSlugs,
      results: audit.results.map((r) => ({ index: r.index, slug: r.slug, dir: r.dir, ok: r.ok, checks: r.checks, version: r.manifest?.version ?? null })),
    }, null, 2) + "\n");
  } else {
    const lines = [`ClawHub manifest audit: ${audit.passed}/${audit.total} passed`];
    for (const r of audit.results) {
      const bad = Object.entries(r.checks).filter(([, v]) => !v).map(([k]) => k);
      lines.push(`#${String(r.index).padStart(2, "0")} ${r.slug}: ${r.ok ? "PASS" : "FAIL " + bad.join(", ")}`);
    }
    lines.push(`em dashes: ${audit.emDashHits}, en dashes: ${audit.enDashHits}, external deps: ${audit.externalDeps}`);
    process.stdout.write(lines.join("\n") + "\n");
  }
  return audit.failed === 0 && audit.total === SKILLS.length ? 0 : 1;
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === undefined || cmd === "--help" || cmd === "-h" || cmd === "help") { process.stdout.write(HELP); return 0; }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") { process.stdout.write(VERSION + "\n"); return 0; }
  if (cmd === "list") return cmdList(rest);
  if (cmd === "install-mcp") return cmdInstallMcp(rest);
  if (cmd === "audit-clawhub") return cmdAudit(rest);
  if (cmd === "run") return cmdRun(rest[0], rest.slice(1));
  if (cmd.startsWith("-")) throw new UsageError(`unknown option: ${cmd}. Try --help`);
  return cmdRun(cmd, rest);
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (err) => {
    if (err instanceof UsageError) fail(err.message, 2);
    process.stderr.write(`${PACK_NAME}: ${err?.stack ?? err}\n`);
    process.exitCode = 1;
  },
);
