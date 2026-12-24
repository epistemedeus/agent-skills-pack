#!/usr/bin/env node
import { VERSION, GRADES, ProbeError, isUrl, gradeHeaders, gradeRank, probeUrl, loadHeaderFile } from "./lib.mjs";

const HELP = `http-security-header-grader ${VERSION}

Grade any HTTP or HTTPS URL, or an offline header JSON or raw header file, on modern web and API security headers. Returns a 0 to 100 score, a letter grade from A+ to F, per-header findings, and remediation snippets.

Usage:
  http-security-header-grader <url-or-file> [options]

Options:
  --min-grade <grade>   CI gate: A+, A, B, C, D, or F (default C)
  --method GET|HEAD     Probe method (default GET)
  --timeout <ms>        Probe timeout in milliseconds (default 10000)
  --json                Print the full result as JSON
  --help                Show this help
  --version             Print the version

Exit codes:
  0  grade meets --min-grade
  1  grade below --min-grade, or fetch error
  2  usage error
`;

class UsageError extends Error {}

export function parseArgs(argv) {
  const o = { target: null, minGrade: "C", method: "GET", timeoutMs: 10000, json: false, help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    let inline;
    if (a.startsWith("--") && a.includes("=")) {
      const eq = a.indexOf("=");
      inline = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    const take = () => {
      if (inline !== undefined) return inline;
      if (i + 1 >= argv.length) throw new UsageError(a + " needs a value");
      return argv[++i];
    };
    if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--version" || a === "-V") o.version = true;
    else if (a === "--json") o.json = true;
    else if (a === "--min-grade") {
      const g = take().toUpperCase();
      if (!GRADES.includes(g)) throw new UsageError("--min-grade must be one of " + GRADES.join(", "));
      o.minGrade = g;
    } else if (a === "--method") {
      const m = take().toUpperCase();
      if (m !== "GET" && m !== "HEAD") throw new UsageError("--method must be GET or HEAD");
      o.method = m;
    } else if (a === "--timeout") {
      const n = Number(take());
      if (!Number.isFinite(n) || n <= 0) throw new UsageError("--timeout needs a positive number of milliseconds");
      o.timeoutMs = n;
    } else if (a.startsWith("-") && a !== "-") throw new UsageError("unknown option: " + a);
    else if (o.target === null) o.target = a;
    else throw new UsageError("unexpected argument: " + a);
  }
  return o;
}

function textReport(r) {
  const lines = [];
  lines.push("http-security-header-grader: " + (r.final_url || r.target));
  lines.push("grade: " + r.grade + "  score: " + r.score + "/100  min-grade: " + r.min_grade + "  gate: " + (r.passed ? "PASS" : "FAIL"));
  if (r.http_status !== null && r.http_status !== undefined) lines.push("http status: " + r.http_status);
  for (const c of r.checks) lines.push("  [" + c.status.toUpperCase().padEnd(4) + "] " + c.header + "  " + c.points + "/" + c.max_points + "  " + c.detail);
  if (r.remediations.length) {
    lines.push("remediations:");
    for (const m of r.remediations) lines.push("  " + m.fix);
  }
  return lines.join("\n") + "\n";
}

export async function main(argv) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    process.stderr.write("usage error: " + e.message + "\n\n" + HELP);
    return 2;
  }
  if (o.help) { process.stdout.write(HELP); return 0; }
  if (o.version) { process.stdout.write(VERSION + "\n"); return 0; }
  if (!o.target) { process.stderr.write("usage error: missing <url-or-file>\n\n" + HELP); return 2; }

  let target;
  try {
    if (isUrl(o.target)) {
      const p = await probeUrl(o.target, { method: o.method, timeoutMs: o.timeoutMs });
      target = { source: "url", target: o.target, final_url: p.final_url, http_status: p.status, method: o.method, redirects: p.redirects, headers: p.headers, https: p.https };
    } else {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(o.target)) throw new ProbeError("target must be an http or https URL or a file path");
      const f = await loadHeaderFile(o.target);
      // Offline headers are graded as an HTTPS response unless the file names a plain http URL.
      target = { source: "file", target: o.target, final_url: f.url, http_status: f.status, method: null, redirects: [], headers: f.headers, https: f.https !== false };
    }
  } catch (e) {
    if (!(e instanceof ProbeError)) throw e;
    if (o.json) process.stdout.write(JSON.stringify({ status: "error", target: o.target, error: e.message }, null, 2) + "\n");
    else process.stderr.write("error: " + e.message + "\n");
    return 1;
  }

  const g = gradeHeaders(target.headers, { https: target.https });
  const passed = gradeRank(g.grade) >= gradeRank(o.minGrade);
  const result = {
    status: passed ? "pass" : "fail",
    source: target.source,
    target: target.target,
    final_url: target.final_url,
    http_status: target.http_status,
    method: target.method,
    redirects: target.redirects,
    score: g.score,
    grade: g.grade,
    min_grade: o.minGrade,
    passed,
    points: g.points,
    checks: g.checks,
    remediations: g.remediations,
    headers: g.headers_seen,
  };
  process.stdout.write(o.json ? JSON.stringify(result, null, 2) + "\n" : textReport(result));
  return passed ? 0 : 1;
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { process.stderr.write("error: " + e.message + "\n"); process.exitCode = 1; });
