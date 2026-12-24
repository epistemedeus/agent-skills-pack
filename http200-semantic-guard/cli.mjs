#!/usr/bin/env node
// http200-semantic-guard CLI. Zero dependencies, Node 22 built-ins only.
import { readFile } from "node:fs/promises";
import * as lib from "./lib.mjs";
const { analyze, VERSION } = lib;

const HELP = "http200-semantic-guard " + VERSION + "\n"
  + "Catches silent semantic bugs hidden under HTTP 200 OK: wrong-entity returns, unit and\n"
  + "currency drift, renamed or missing fields, type changes, and soft-errors in 200.\n\n"
  + "Usage:\n"
  + "  http200-semantic-guard check [--input <file.json> | --url <url> | --stdin]\n"
  + "        [--contract <contract.json>] [--baseline <baseline.json>]\n"
  + "        [--expect <path=value>]... [--json]\n"
  + "  http200-semantic-guard --help\n"
  + "  http200-semantic-guard --version\n\n"
  + "Input:\n"
  + "  --input <file>       Saved response: raw JSON, raw text, or { status, headers, body }.\n"
  + "  --url <url>          Fetch the URL with GET and inspect status, content-type, and body.\n"
  + "  --stdin              Read the response from standard input.\n\n"
  + "References:\n"
  + "  --contract <file>    Contract JSON: entity, requiredFields, types, numeric rules.\n"
  + "  --baseline <file>    Known-good response used for schema, magnitude, and currency checks.\n"
  + "  --expect <path=val>  Assert a dot-path value, for example user.id=usr_123. Repeatable.\n\n"
  + "Output:\n"
  + "  --json               Print the structured report as JSON.\n\n"
  + "Exit codes:\n"
  + "  0  clean\n"
  + "  1  semantic bug detected\n"
  + "  2  usage or runtime error\n";

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { command: null, input: null, url: null, stdin: false, contract: null, baseline: null, expect: [], json: false, help: false, version: false };
  const args = [...argv];
  if (args[0] && !args[0].startsWith("-")) opts.command = args.shift();
  const need = (flag, i) => {
    if (i + 1 >= args.length) throw new UsageError(flag + " needs a value.");
    return args[i + 1];
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const flag = eq > 0 ? a.slice(0, eq) : a;
    const inline = eq > 0 ? a.slice(eq + 1) : null;
    const take = () => {
      if (inline !== null) return inline;
      const v = need(flag, i);
      i++;
      return v;
    };
    switch (flag) {
      case "--input": case "-i": opts.input = take(); break;
      case "--url": case "-u": opts.url = take(); break;
      case "--stdin": opts.stdin = true; break;
      case "--contract": case "-c": opts.contract = take(); break;
      case "--baseline": case "-b": opts.baseline = take(); break;
      case "--expect": case "-e": opts.expect.push(take()); break;
      case "--json": opts.json = true; break;
      case "--help": case "-h": opts.help = true; break;
      case "--version": case "-v": opts.version = true; break;
      default:
        if (!flag.startsWith("-") && !opts.input && !opts.command) { opts.command = "check"; opts.input = flag; break; }
        if (!flag.startsWith("-") && opts.command === "check" && !opts.input) { opts.input = flag; break; }
        throw new UsageError("Unknown argument " + a + ".");
    }
  }
  return opts;
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

function parseBodyText(text) {
  const t = text.trim();
  if (t.startsWith("{") || t.startsWith("[")) {
    try { return JSON.parse(t); } catch { return text; }
  }
  return text;
}

async function readJsonFile(path, label) {
  let text;
  try { text = await readFile(path, "utf8"); } catch (e) { throw new UsageError("Cannot read " + label + " " + path + ": " + e.code); }
  try { return JSON.parse(text); } catch (e) { throw new UsageError(label + " " + path + " is not valid JSON: " + e.message); }
}

function printHuman(report) {
  const lines = [report.summary];
  for (const f of report.findings) {
    lines.push("  [" + f.severity + "] " + f.id + " " + f.path + ": " + f.message);
  }
  process.stdout.write(lines.join("\n") + "\n");
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write("error: " + e.message + "\n\n" + HELP);
    return 2;
  }
  if (opts.version) { process.stdout.write(VERSION + "\n"); return 0; }
  if (opts.help || (!opts.command && process.argv.length <= 2)) { process.stdout.write(HELP); return 0; }
  if (opts.command !== "check") {
    process.stderr.write("error: unknown command " + opts.command + ".\n\n" + HELP);
    return 2;
  }

  try {
    const sources = [opts.input, opts.url, opts.stdin ? "stdin" : null].filter(Boolean);
    if (sources.length === 0 && !process.stdin.isTTY) opts.stdin = true;
    const count = [opts.input, opts.url, opts.stdin ? "stdin" : null].filter(Boolean).length;
    if (count === 0) throw new UsageError("Provide one of --input <file>, --url <url>, or --stdin.");
    if (count > 1) throw new UsageError("Use only one of --input, --url, or --stdin.");

    let input;
    let meta = {};
    if (opts.input) {
      let text;
      try { text = await readFile(opts.input, "utf8"); } catch (e) { throw new UsageError("Cannot read input " + opts.input + ": " + e.code); }
      input = parseBodyText(text);
    } else if (opts.stdin) {
      input = parseBodyText(await readStdin());
    } else {
      let res;
      try {
        res = await fetch(opts.url, { redirect: "follow", headers: { accept: "application/json, */*" } });
      } catch (e) {
        throw new UsageError("Fetch failed for " + opts.url + ": " + (e.cause?.code ?? e.message));
      }
      const text = await res.text();
      input = parseBodyText(text);
      meta = { status: res.status, contentType: res.headers.get("content-type") };
    }

    const contract = opts.contract ? await readJsonFile(opts.contract, "contract") : {};
    if (contract === null || typeof contract !== "object" || Array.isArray(contract)) throw new UsageError("Contract must be a JSON object.");
    const baseline = opts.baseline ? await readJsonFile(opts.baseline, "baseline") : null;

    let expect;
    try {
      const { parseExpect } = lib;
      expect = opts.expect.map(parseExpect);
    } catch (e) { throw new UsageError(e.message); }

    for (const r of contract.entity ?? []) {
      if (!r || typeof r.path !== "string") throw new UsageError("Each contract.entity rule needs a path.");
      if (typeof r.regex === "string") {
        try { new RegExp(r.regex); } catch (e) { throw new UsageError("Invalid regex in contract.entity for " + r.path + ": " + e.message); }
      }
    }

    const report = analyze(input, { contract, baseline, expect, meta });
    if (opts.json) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    else printHuman(report);
    return report.ok ? 0 : 1;
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write("error: " + e.message + "\n");
      return 2;
    }
    process.stderr.write("error: " + (e && e.message ? e.message : String(e)) + "\n");
    return 2;
  }
}

main().then((code) => { process.exitCode = code; });
