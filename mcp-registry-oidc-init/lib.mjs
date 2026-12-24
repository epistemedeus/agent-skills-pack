// mcp-registry-oidc-init: generates and validates Official MCP Registry server.json
// plus a GitHub Actions publish workflow using github-oidc. Node built-ins only.
import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import path from "node:path";

export const VERSION = "1.0.0";
export const SCHEMA_URL = "https://static.modelcontextprotocol.io/schemas/2025-10-17/server.schema.json";
export const SCHEMA_URL_RE = /^https:\/\/static\.modelcontextprotocol\.io\/schemas\/\d{4}-\d{2}-\d{2}\/server\.schema\.json$/;
export const SERVER_FILE = "server.json";
export const WORKFLOW_FILE = ".github/workflows/publish-mcp-registry.yml";
export const WORKFLOW_ALTERNATES = [
  ".github/workflows/publish-mcp-registry.yaml",
  ".github/workflows/publish-mcp.yml",
  ".github/workflows/publish-mcp.yaml",
];
export const DESCRIPTION_MAX = 100;
export const MCP_PUBLISHER_VERSION = "v1.8.1";

const NAME_RE = /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+\/[a-zA-Z0-9._-]+$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const REGISTRY_TYPES = new Set(["npm", "pypi", "oci", "nuget", "mcpb"]);
const REMOTE_TYPES = new Set(["streamable-http", "sse"]);

export function isReverseDnsName(name) {
  return typeof name === "string" && name.length >= 3 && name.length <= 200 && NAME_RE.test(name);
}

export function isSemver(v) {
  return typeof v === "string" && SEMVER_RE.test(v);
}

export function isHttpsUrl(value) {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function finding(level, id, file, message, fix) {
  return { level, id, file, message, fix };
}

// ---------- generation ----------

export function validateInitOptions(opts) {
  const errors = [];
  const warnings = [];
  if (!opts.name) errors.push(finding("error", "INIT-001", SERVER_FILE, "--name is required", "Pass --name io.github.<owner>/<server>"));
  else if (!isReverseDnsName(opts.name)) errors.push(finding("error", "INIT-002", SERVER_FILE, "--name " + JSON.stringify(opts.name) + " is not reverse-DNS with exactly one slash", "Use io.github.<owner>/<server> or <reverse-domain>/<server>"));
  if (!opts.version) errors.push(finding("error", "INIT-003", SERVER_FILE, "--version is required", "Pass --version 1.0.0"));
  else if (!isSemver(opts.version)) errors.push(finding("error", "INIT-004", SERVER_FILE, "--version " + JSON.stringify(opts.version) + " is not semantic versioning", "Use MAJOR.MINOR.PATCH, for example 1.0.0"));
  const desc = (opts.description ?? "").trim();
  if (!desc) errors.push(finding("error", "INIT-005", SERVER_FILE, "--description is required and must be non-empty", "Pass a short capability description"));
  else if (desc.length > DESCRIPTION_MAX) warnings.push(finding("warning", "INIT-006", SERVER_FILE, "--description is " + desc.length + " characters; the registry schema allows " + DESCRIPTION_MAX, "Shorten the description to " + DESCRIPTION_MAX + " characters or fewer"));
  if (opts.remoteUrl !== undefined && !isHttpsUrl(opts.remoteUrl)) errors.push(finding("error", "INIT-007", SERVER_FILE, "--remote-url " + JSON.stringify(opts.remoteUrl) + " must be an HTTPS URL", "Use https://your-host.example/mcp"));
  if (opts.npmPackage !== undefined && !NPM_NAME_RE.test(opts.npmPackage)) errors.push(finding("error", "INIT-008", SERVER_FILE, "--npm-package " + JSON.stringify(opts.npmPackage) + " is not a valid npm package name", "Use a lowercase npm name such as my-server or @scope/my-server"));
  if (opts.remoteUrl === undefined && opts.npmPackage === undefined) errors.push(finding("error", "INIT-009", SERVER_FILE, "at least one of --remote-url or --npm-package is required", "Pass --remote-url https://your-host.example/mcp, --npm-package <pkg>, or both"));
  if (opts.repo !== undefined && !isHttpsUrl(opts.repo)) errors.push(finding("error", "INIT-010", SERVER_FILE, "--repo " + JSON.stringify(opts.repo) + " must be an HTTPS URL", "Use https://github.com/<org>/<repo>"));
  if (opts.title !== undefined && (opts.title.trim().length < 1 || opts.title.length > 100)) errors.push(finding("error", "INIT-011", SERVER_FILE, "--title must be 1 to 100 characters", "Shorten the title"));
  return { errors, warnings };
}

function repoSource(url) {
  const host = new URL(url).hostname.toLowerCase();
  if (host === "github.com" || host.endsWith(".github.com")) return "github";
  if (host === "gitlab.com") return "gitlab";
  return host;
}

export function buildServerJson(opts) {
  const server = { $schema: SCHEMA_URL, name: opts.name };
  if (opts.title) server.title = opts.title.trim();
  server.description = opts.description.trim();
  server.version = opts.version;
  if (opts.repo) server.repository = { url: opts.repo, source: repoSource(opts.repo) };
  if (opts.npmPackage) {
    server.packages = [{
      registryType: "npm",
      identifier: opts.npmPackage,
      version: opts.version,
      transport: { type: "stdio" },
    }];
  }
  if (opts.remoteUrl) server.remotes = [{ type: "streamable-http", url: opts.remoteUrl }];
  return JSON.stringify(server, null, 2) + "\n";
}

export function buildWorkflow(opts = {}) {
  const npmSteps = opts.npmPackage ? [
    "",
    "      - name: Set up Node.js",
    "        uses: actions/setup-node@v5",
    "        with:",
    '          node-version: "lts/*"',
    '          registry-url: "https://registry.npmjs.org"',
    "",
    "      - name: Install dependencies",
    "        run: if [ -f package-lock.json ]; then npm ci; else npm install; fi",
    "",
    "      - name: Run tests",
    "        run: npm test --if-present",
    "",
    "      - name: Build package",
    "        run: npm run build --if-present",
    "",
    "      - name: Publish package to npm",
    "        run: npm publish --access public",
    "        env:",
    "          NODE_AUTH_TOKEN: $" + "{{ secrets.NPM_TOKEN }}",
  ].join("\n") + "\n" : "";
  const lines = [
    "name: Publish to MCP Registry",
    "",
    "on:",
    "  push:",
    '    tags: ["v*"]',
    "  workflow_dispatch:",
    "",
    "permissions:",
    "  contents: read",
    "",
    "jobs:",
    "  publish:",
    "    runs-on: ubuntu-latest",
    "    permissions:",
    "      id-token: write",
    "      contents: read",
    "    env:",
    "      MCP_PUBLISHER_VERSION: " + MCP_PUBLISHER_VERSION,
    "    steps:",
    "      - name: Checkout code",
    "        uses: actions/checkout@v5",
    ...npmSteps.replace(/\n$/, "").split("\n").slice(npmSteps ? 1 : 1).filter((_, i) => npmSteps || i === -1),
    "      - name: Install cosign",
    "        uses: sigstore/cosign-installer@6f9f17788090df1f26f669e9d70d6ae9567deba6 # v4.1.2",
    "",
    "      - name: Download and verify mcp-publisher",
    "        run: |",
    "          set -euo pipefail",
    "          os=\"$(uname -s | tr '[:upper:]' '[:lower:]')\"",
    "          arch=\"$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')\"",
    "          archive=\"mcp-publisher_@@os@@_@@arch@@.tar.gz\"",
    "          base_url=\"https://github.com/modelcontextprotocol/registry/releases/download/@@ver@@\"",
    "          curl --fail --location --silent --show-error --output \"$archive\" \"$base_url/$archive\"",
    "          curl --fail --location --silent --show-error --output \"$archive.sigstore.json\" \"$base_url/$archive.sigstore.json\"",
    "          cosign verify-blob \\",
    "            --bundle \"$archive.sigstore.json\" \\",
    "            --certificate-identity \"https://github.com/modelcontextprotocol/registry/.github/workflows/release.yml@refs/tags/@@ver@@\" \\",
    "            --certificate-oidc-issuer \"https://token.actions.githubusercontent.com\" \\",
    "            \"$archive\"",
    "          tar xzf \"$archive\" mcp-publisher",
    "          rm -f \"$archive\" \"$archive.sigstore.json\"",
    "",
    "      - name: Align server.json version with tag",
    "        if: startsWith(github.ref, 'refs/tags/v')",
    "        run: |",
    "          VERSION=\"@@refname@@\"",
    "          node -e 'const fs=require(\"fs\");const s=JSON.parse(fs.readFileSync(\"server.json\",\"utf8\"));s.version=process.argv[1];for(const p of s.packages||[]){if(p.version)p.version=process.argv[1]}fs.writeFileSync(\"server.json\",JSON.stringify(s,null,2)+\"\\n\")' \"$VERSION\"",
    "",
    "      - name: Login to MCP Registry with GitHub OIDC",
    "        run: ./mcp-publisher login github-oidc",
    "",
    "      - name: Publish to MCP Registry",
    "        run: ./mcp-publisher publish",
    "",
  ];
  return lines.join("\n")
    .replaceAll("@@os@@", "$" + "{os}")
    .replaceAll("@@arch@@", "$" + "{arch}")
    .replaceAll("@@ver@@", "$" + "{MCP_PUBLISHER_VERSION}")
    .replaceAll("@@refname@@", "$" + "{GITHUB_REF_NAME#v}");
}

export async function init(opts) {
  const { errors, warnings } = validateInitOptions(opts);
  const outDir = path.resolve(opts.outDir ?? ".");
  const base = { command: "init", outDir, dryRun: Boolean(opts.dryRun) };
  if (errors.length) return { ...base, ok: false, exitCode: 1, written: [], files: {}, errors, warnings };
  const files = {
    [SERVER_FILE]: buildServerJson(opts),
    [WORKFLOW_FILE]: buildWorkflow(opts),
  };
  const written = [];
  if (!opts.dryRun) {
    await mkdir(path.join(outDir, ".github", "workflows"), { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      await writeFile(path.join(outDir, rel), content, "utf8");
      written.push(path.join(outDir, rel));
    }
  }
  const check = validateContents(files[SERVER_FILE], files[WORKFLOW_FILE]);
  return {
    ...base,
    ok: check.errors.length === 0,
    exitCode: check.errors.length ? 1 : 0,
    written,
    files,
    errors: check.errors,
    warnings: [...warnings, ...check.warnings],
  };
}

// ---------- validation ----------

export function validateServerJson(text) {
  const errors = [];
  const warnings = [];
  const f = SERVER_FILE;
  let s;
  try {
    s = JSON.parse(text);
  } catch (e) {
    errors.push(finding("error", "SRV-001", f, "server.json is not valid JSON: " + e.message, "Fix the JSON syntax"));
    return { errors, warnings, server: null };
  }
  if (!s || typeof s !== "object" || Array.isArray(s)) {
    errors.push(finding("error", "SRV-002", f, "server.json must be a JSON object", "Use an object with name, description, and version"));
    return { errors, warnings, server: null };
  }
  if (s.$schema === undefined) warnings.push(finding("warning", "SRV-003", f, "$schema is missing", 'Set "$schema": "' + SCHEMA_URL + '"'));
  else if (typeof s.$schema !== "string" || !SCHEMA_URL_RE.test(s.$schema)) errors.push(finding("error", "SRV-004", f, "$schema " + JSON.stringify(s.$schema) + " is not an Official MCP Registry server schema URL", 'Set "$schema": "' + SCHEMA_URL + '"'));
  else if (s.$schema !== SCHEMA_URL) warnings.push(finding("info", "SRV-005", f, "$schema points at " + s.$schema, "The generated default is " + SCHEMA_URL));

  if (!isReverseDnsName(s.name)) errors.push(finding("error", "SRV-006", f, "name " + JSON.stringify(s.name) + " is not reverse-DNS with exactly one slash", "Use io.github.<owner>/<server> or <reverse-domain>/<server>"));

  if (typeof s.version !== "string" || !s.version) errors.push(finding("error", "SRV-007", f, "version is missing", "Set version to a semantic version such as 1.0.0"));
  else if (!isSemver(s.version)) errors.push(finding("error", "SRV-008", f, "version " + JSON.stringify(s.version) + " is not semantic versioning or is a version range", "Use MAJOR.MINOR.PATCH, for example 1.0.0"));

  if (typeof s.description !== "string" || !s.description.trim()) errors.push(finding("error", "SRV-009", f, "description is missing or empty", "Add a short capability description"));
  else if (s.description.length > DESCRIPTION_MAX) warnings.push(finding("warning", "SRV-010", f, "description is " + s.description.length + " characters; the registry schema allows " + DESCRIPTION_MAX, "Shorten the description to " + DESCRIPTION_MAX + " characters or fewer"));

  if (s.title !== undefined && (typeof s.title !== "string" || s.title.length < 1 || s.title.length > 100)) errors.push(finding("error", "SRV-011", f, "title must be a string of 1 to 100 characters", "Shorten or remove title"));

  if (s.repository !== undefined) {
    const r = s.repository;
    if (!r || typeof r !== "object" || typeof r.url !== "string" || typeof r.source !== "string") errors.push(finding("error", "SRV-012", f, "repository must have string url and source", 'Use { "url": "https://github.com/org/repo", "source": "github" }'));
    else if (!isHttpsUrl(r.url)) errors.push(finding("error", "SRV-013", f, "repository.url " + JSON.stringify(r.url) + " must be an HTTPS URL", "Use https://github.com/org/repo"));
  }

  const remotes = s.remotes;
  const packages = s.packages;
  if (remotes !== undefined && !Array.isArray(remotes)) errors.push(finding("error", "SRV-014", f, "remotes must be an array", "Use an array of remote transports"));
  if (packages !== undefined && !Array.isArray(packages)) errors.push(finding("error", "SRV-015", f, "packages must be an array", "Use an array of package objects"));
  const hasRemotes = Array.isArray(remotes) && remotes.length > 0;
  const hasPackages = Array.isArray(packages) && packages.length > 0;
  if (!hasRemotes && !hasPackages) errors.push(finding("error", "SRV-016", f, "server.json lists no remotes and no packages", "Add a streamable-http remote, an npm package, or both"));

  if (hasRemotes) remotes.forEach((r, i) => {
    if (!r || typeof r !== "object") { errors.push(finding("error", "SRV-017", f, "remotes[" + i + "] must be an object", 'Use { "type": "streamable-http", "url": "https://..." }')); return; }
    if (!REMOTE_TYPES.has(r.type)) errors.push(finding("error", "SRV-018", f, "remotes[" + i + "].type " + JSON.stringify(r.type) + " must be streamable-http or sse", "Set type to streamable-http"));
    if (typeof r.url !== "string" || !r.url) errors.push(finding("error", "SRV-019", f, "remotes[" + i + "].url is missing", "Set an HTTPS endpoint URL"));
    else if (!/\{[a-zA-Z0-9_]+\}/.test(r.url) && !isHttpsUrl(r.url)) errors.push(finding("error", "SRV-020", f, "remotes[" + i + "].url " + JSON.stringify(r.url) + " must use HTTPS", "Use https://your-host.example/mcp"));
  });

  if (hasPackages) packages.forEach((p, i) => {
    if (!p || typeof p !== "object") { errors.push(finding("error", "SRV-021", f, "packages[" + i + "] must be an object", "Use an object with registryType, identifier, and transport")); return; }
    if (typeof p.registryType !== "string" || !REGISTRY_TYPES.has(p.registryType)) errors.push(finding("error", "SRV-022", f, "packages[" + i + "].registryType " + JSON.stringify(p.registryType) + " must be one of npm, pypi, oci, nuget, mcpb", "Set registryType to npm"));
    if (typeof p.identifier !== "string" || !p.identifier.trim()) errors.push(finding("error", "SRV-023", f, "packages[" + i + "].identifier is missing", "Set the package identifier"));
    else if (p.registryType === "npm" && !NPM_NAME_RE.test(p.identifier)) errors.push(finding("error", "SRV-024", f, "packages[" + i + "].identifier " + JSON.stringify(p.identifier) + " is not a valid npm package name", "Use the published npm package name"));
    if (!p.transport || typeof p.transport !== "object" || !["stdio", "streamable-http", "sse"].includes(p.transport.type)) errors.push(finding("error", "SRV-025", f, "packages[" + i + "].transport.type must be stdio, streamable-http, or sse", 'Set transport to { "type": "stdio" }'));
    if (p.version !== undefined) {
      if (typeof p.version !== "string" || !isSemver(p.version)) errors.push(finding("error", "SRV-026", f, "packages[" + i + "].version " + JSON.stringify(p.version) + " must be a specific semantic version", "Pin the exact published version, for example 1.0.0"));
      else if (typeof s.version === "string" && p.version !== s.version) warnings.push(finding("warning", "SRV-027", f, "packages[" + i + "].version " + p.version + " differs from server version " + s.version, "Keep package and server versions aligned"));
    }
    if (p.registryType === "mcpb" && !/^[a-f0-9]{64}$/.test(p.fileSha256 ?? "")) errors.push(finding("error", "SRV-028", f, "packages[" + i + "] is mcpb and needs a 64 character lowercase hex fileSha256", "Add the SHA-256 of the MCPB file"));
  });
  return { errors, warnings, server: s };
}

const TOKEN_PATTERNS = [
  ["GitHub personal access token", /\bgh[pousr]_[A-Za-z0-9]{20,}/],
  ["GitHub fine-grained token", /\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ["OpenAI style secret key", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["Stripe live secret key", /\b[sr]k_live_[0-9A-Za-z]{8,}/],
  ["AWS access key id", /\bAKIA[0-9A-Z]{16}\b/],
  ["Slack token", /\bxox[baprs]-[0-9A-Za-z-]{10,}/],
  ["JWT", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/],
  ["private key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["npm token", /\bnpm_[A-Za-z0-9]{30,}/],
];

function stripComments(yaml) {
  return yaml.split("\n").map((line) => line.replace(/(^|\s)#.*$/, "$1")).join("\n");
}

export function validateWorkflow(text) {
  const errors = [];
  const warnings = [];
  const f = WORKFLOW_FILE;
  const code = stripComments(text);
  if (!code.trim()) errors.push(finding("error", "WF-001", f, "workflow file is empty", "Regenerate it with mcp-registry-oidc-init init"));

  if (!/^\s*id-token:\s*["']?write["']?\s*$/m.test(code)) errors.push(finding("error", "WF-002", f, "permissions id-token: write is missing, so GitHub cannot issue the OIDC token", "Add permissions: { id-token: write, contents: read } to the publish job"));

  if (!/mcp-publisher\s+login\s+github-oidc\b/.test(code)) errors.push(finding("error", "WF-003", f, "mcp-publisher login github-oidc is missing", "Add a step: run: ./mcp-publisher login github-oidc"));

  if (!/mcp-publisher\s+publish\b/.test(code)) errors.push(finding("error", "WF-004", f, "mcp-publisher publish is missing", "Add a step: run: ./mcp-publisher publish"));
  else if (/mcp-publisher\s+publish\b[^\n]*--dry-run/.test(code)) warnings.push(finding("warning", "WF-005", f, "mcp-publisher publish runs with --dry-run, which validates without publishing", "Remove --dry-run for the release job"));

  const loginIdx = code.search(/mcp-publisher\s+login\s+github-oidc\b/);
  const publishIdx = code.search(/mcp-publisher\s+publish\b/);
  if (loginIdx >= 0 && publishIdx >= 0 && publishIdx < loginIdx) errors.push(finding("error", "WF-006", f, "mcp-publisher publish runs before mcp-publisher login github-oidc", "Log in before publishing"));

  if (!/^\s*workflow_dispatch:/m.test(code)) warnings.push(finding("warning", "WF-007", f, "workflow_dispatch trigger is missing", "Add workflow_dispatch so the workflow can be run manually"));
  if (!/tags:/.test(code)) warnings.push(finding("warning", "WF-008", f, "no tag trigger found", "Trigger on push tags such as v*"));

  for (const [label, re] of TOKEN_PATTERNS) {
    const m = code.match(re);
    if (m) {
      const line = code.slice(0, m.index).split("\n").length;
      errors.push(finding("error", "WF-009", f, "hardcoded " + label + " found on line " + line, "Remove the literal credential and rely on GitHub OIDC"));
    }
  }
  const literalRe = /(?:--token[= ]+|(?:^|\s)(?:token|password)\s*:\s*)(["']?)([^\s"']+)\1/gim;
  for (const hit of code.matchAll(literalRe)) {
    const value = hit[2];
    if (!/^\$\{\{/.test(value) && !/^\$[A-Za-z_{(]/.test(value)) {
      const line = code.slice(0, hit.index).split("\n").length;
      errors.push(finding("error", "WF-010", f, "a literal credential is passed to a token or password field on line " + line, "Reference $" + "{{ secrets.NAME }} or use GitHub OIDC"));
    }
  }
  if (/mcp-publisher\s+login\s+github\s+--token/.test(code)) warnings.push(finding("warning", "WF-011", f, "workflow logs in with a GitHub token instead of github-oidc", "Use mcp-publisher login github-oidc"));
  return { errors, warnings };
}

export function validateContents(serverText, workflowText) {
  const a = serverText === null
    ? { errors: [finding("error", "SRV-000", SERVER_FILE, "server.json not found", "Run mcp-registry-oidc-init init to generate it")], warnings: [] }
    : validateServerJson(serverText);
  const b = workflowText === null
    ? { errors: [finding("error", "WF-000", WORKFLOW_FILE, WORKFLOW_FILE + " not found", "Run mcp-registry-oidc-init init to generate it")], warnings: [] }
    : validateWorkflow(workflowText);
  return { errors: [...a.errors, ...b.errors], warnings: [...a.warnings, ...b.warnings], server: a.server ?? null };
}

async function readOrNull(p) {
  try { return await readFile(p, "utf8"); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
}

export async function validateDir(dir) {
  const root = path.resolve(dir);
  const st = await stat(root).catch(() => null);
  if (!st || !st.isDirectory()) {
    const e = new Error("directory not found: " + root);
    e.usage = true;
    throw e;
  }
  const serverText = await readOrNull(path.join(root, SERVER_FILE));
  let workflowPath = path.join(root, WORKFLOW_FILE);
  let workflowText = await readOrNull(workflowPath);
  if (workflowText === null) {
    for (const alt of WORKFLOW_ALTERNATES) {
      const t = await readOrNull(path.join(root, alt));
      if (t !== null) { workflowText = t; workflowPath = path.join(root, alt); break; }
    }
  }
  const r = validateContents(serverText, workflowText);
  return {
    command: "validate",
    dir: root,
    ok: r.errors.length === 0,
    exitCode: r.errors.length ? 1 : 0,
    files: { server: serverText === null ? null : path.join(root, SERVER_FILE), workflow: workflowText === null ? null : workflowPath },
    server: r.server ? {
      name: r.server.name ?? null,
      version: r.server.version ?? null,
      remotes: Array.isArray(r.server.remotes) ? r.server.remotes.length : 0,
      packages: Array.isArray(r.server.packages) ? r.server.packages.length : 0,
    } : null,
    counts: { errors: r.errors.length, warnings: r.warnings.filter((w) => w.level === "warning").length },
    errors: r.errors,
    warnings: r.warnings,
  };
}
